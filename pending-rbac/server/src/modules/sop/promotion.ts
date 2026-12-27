import { ConflictException, ForbiddenException } from '@nestjs/common';
import { z } from 'zod';
import { requestContext } from '../../common/context/request-context';
import { PrismaService } from '../../infra/prisma/prisma.service';
import { ActionReader, requireParticipant } from '../actions/action-reader';
import { uuid } from '../organization/inputs';
import { write } from '../organization/write-transaction';
import { StoreAccessService } from '../permissions/store-access.service';
import { readHistoricalTags } from '../tags/tag-history';
import { lockWorkStore } from '../transfers/work-store-lock';
import { aggregate, Event } from './frequency';
import { supervisor } from './scope';

const text = z
  .string()
  .trim()
  .min(1)
  .refine((value) => !/[\0\p{Surrogate}]/u.test(value));
const base = z.object({ title: text, description: text }).strict();
const single = base.extend({ biz_type: z.enum(['MEMO_CARD', 'ACTION_ITEM']), biz_id: uuid });
export const promotion = z.union([
  single,
  base.extend({ tag_item_id: uuid, version: z.string().regex(/^[a-f0-9]{64}$/) }),
]);
type Input = z.output<typeof promotion>;

function stale(): never {
  throw new ConflictException('来源已变化或已提报，请刷新后核对');
}
function denied(): never {
  throw new ForbiddenException('无权提报该来源');
}

async function one(
  db: PrismaService,
  access: StoreAccessService,
  supervised: Set<string>,
  input: z.output<typeof single>,
) {
  let cardId = input.biz_id;
  if (input.biz_type === 'ACTION_ITEM') {
    const action = await db.actionItem.findFirst({
      where: { id: input.biz_id, actionType: 'COMPLIANCE_FIX' },
    });
    if (!action || !supervised.has(action.storeId)) denied();
    requireParticipant(action);
    if (action.promotedSopId) stale();
    const complaint =
      action.sourceType === 'MEMO' && action.sourceId
        ? await db.memoCard.findFirst({
            where: { id: action.sourceId, category: { workstream: 'A', code: 'COMPLAINT' } },
            select: { id: true, actionItemId: true },
          })
        : null;
    if (!complaint)
      return {
        event: {
          biz_type: 'ACTION_ITEM',
          biz_id: action.id,
          store_id: action.storeId,
          occurred_at: action.createdAt.toISOString(),
        } satisfies Event,
        categoryId: action.categoryId,
      };
    if (complaint.actionItemId !== action.id) stale();
    cardId = complaint.id;
  }
  const { where } = await access.memoScope();
  const card = await db.memoCard.findFirst({
    where: { id: cardId, AND: where, category: { workstream: 'A', code: 'COMPLAINT' } },
    include: { memo: { select: { storeId: true } } },
  });
  if (!card || !supervised.has(card.memo.storeId)) denied();
  if (card.promotedSopId) stale();
  return {
    event: {
      biz_type: 'MEMO_CARD',
      biz_id: card.id,
      store_id: card.memo.storeId,
      occurred_at: card.createdAt.toISOString(),
    } satisfies Event,
    categoryId: card.categoryId,
  };
}

async function resolve(db: PrismaService, access: StoreAccessService, input: Input) {
  const { supervised, operator } = await supervisor(access);
  if ('biz_id' in input) {
    const { event, categoryId } = await one(db, access, supervised, input);
    const historical = await readHistoricalTags(db, event.biz_type, [event.biz_id]);
    return {
      operator,
      categoryId,
      events: [event],
      tags: historical.get(event.biz_id) ?? [],
      from: event.occurred_at,
      to: event.occurred_at,
    };
  }
  const [group] = await aggregate(db, supervised, { tag_item_id: input.tag_item_id });
  if (!group || group.alert.version !== input.version) stale();
  return { ...group, operator, tags: [{ id: input.tag_item_id, name: group.alert.tag_name }] };
}

function stores(events: Event[]) {
  return [...new Set(events.map((e) => e.store_id))].sort();
}

async function associate(db: PrismaService, events: Event[], promotedSopId: string) {
  for (let offset = 0; offset < events.length; offset += 500) {
    const batch = events.slice(offset, offset + 500);
    const cards = batch.filter((e) => e.biz_type === 'MEMO_CARD').map((e) => e.biz_id);
    const fixes = batch.filter((e) => e.biz_type === 'ACTION_ITEM').map((e) => e.biz_id);
    if (cards.length) {
      const rows = await db.memoCard.findMany({
        where: { id: { in: cards } },
        select: {
          id: true,
          actionItemId: true,
          memo: { select: { storeId: true } },
          actionItem: {
            select: { sourceType: true, sourceId: true, storeId: true, actionType: true },
          },
        },
      });
      for (const row of rows) {
        if (!row.actionItemId) continue;
        const linked = row.actionItem;
        if (
          !linked ||
          linked.sourceType !== 'MEMO' ||
          linked.sourceId !== row.id ||
          linked.storeId !== row.memo.storeId ||
          linked.actionType !== 'COMPLIANCE_FIX'
        )
          stale();
        fixes.push(row.actionItemId);
      }
      const result = await db.memoCard.updateMany({
        where: { id: { in: cards }, promotedSopId: null },
        data: { promotedSopId },
      });
      if (result.count !== cards.length) stale();
    }
    if (fixes.length) {
      const result = await db.actionItem.updateMany({
        where: { id: { in: fixes }, actionType: 'COMPLIANCE_FIX', promotedSopId: null },
        data: { promotedSopId },
      });
      if (result.count !== fixes.length) stale();
    }
  }
}

export async function promote(
  db: PrismaService,
  access: StoreAccessService,
  reader: ActionReader,
  input: Input,
) {
  // Discover the lock set without holding any locks. Never persist this first read.
  const locks = await db.$transaction(
    async () => stores((await resolve(db, access, input)).events),
    { isolationLevel: 'RepeatableRead' },
  );
  return write(db, async () => {
    for (const id of locks) await lockWorkStore(db, id);
    const { operator, categoryId, events, tags, from, to } = await resolve(db, access, input);
    if (stores(events).join() !== locks.join()) stale();
    const tenantId = requestContext.requireTenant();
    const { userId, userNameSnapshot: name } = operator;
    const action = await db.actionItem.create({
      data: {
        tenantId,
        storeId: events[0].store_id,
        categoryId,
        actionType: 'SOP_SUGGESTION',
        title: input.title,
        description: input.description,
        sourceType: 'MANUAL',
        sourceId: null,
        status: 'TODO',
        riskLevel: 'NEUTRAL',
        creatorUserId: userId,
        creatorNameSnapshot: name,
        assigneeUserId: userId,
        assigneeNameSnapshot: name,
        reviewerUserId: userId,
        reviewerNameSnapshot: name,
        sopSnapshot: {
          sources: events,
          tags,
          from,
          to,
          store_count: locks.length,
          hit_count: events.length,
        },
      },
    });
    if (tags.length)
      await db.bizTagRelation.createMany({
        data: tags.map((tag) => ({
          tenantId,
          bizType: 'ACTION_ITEM' as const,
          bizId: action.id,
          tagItemId: tag.id,
          tagNameSnapshot: tag.name,
        })),
      });
    await associate(db, events, action.id);
    return (await reader.present([action], false, new Date()))[0];
  });
}
