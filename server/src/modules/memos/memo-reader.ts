import { detailFields, unavailable } from '../sop/detail';
import { ActionReader } from '../actions/action-reader';
import { Injectable, NotFoundException } from '@nestjs/common';
import { MemoCard, Prisma, VoiceMemo } from '@prisma/client';
import { z } from 'zod';
import { requestContext } from '../../common/context/request-context';
import { PrismaService } from '../../infra/prisma/prisma.service';
import { Evidence } from './report-work';
import { decodeCursor, encodeCursor, parse, uuid } from '../organization/inputs';
import { digest } from '../actions/confirmations';
import { denied } from '../permissions/authorization-errors';
import { AuthorizationService, rejectStoreAccess } from '../permissions/store-access.service';
import { HistoricalTag, presentTags, readHistoricalTags } from '../tags/tag-history';
import { TagRelationsService } from '../tags/tag-relations.service';
import { currentPermissions, memoTaskType } from '../permissions/candidate-source';
import { Operation } from '../permissions/catalog';
import { pinned } from '../notifications/memo-alerts';
export const memoReads = ['memo.own.read', 'memo.managed.read', 'memo.handover.read'] as const;
import { MemoQuery } from './memo-inputs';

const position = z.object({
  createdAt: z.string().datetime().pipe(z.coerce.date()),
  id: uuid,
  pinned: z.boolean().optional(),
});
type Position = z.infer<typeof position>;
type Card = MemoCard & { category: { code: string } };
type Row = VoiceMemo & { cards: Card[] };
function hasPinned(row: Row) {
  return row.cards.some((card) => pinned(card.category.code, card.riskLevel));
}

function before(cursor?: Position): Prisma.VoiceMemoWhereInput {
  if (!cursor) return {};
  return {
    OR: [
      { createdAt: { lt: cursor.createdAt } },
      { createdAt: cursor.createdAt, id: { lt: cursor.id } },
    ],
  };
}

// Called only after filtering by current store and card visibility.
export function presentCard(
  card: Card,
  tags: HistoricalTag[],
  recipient: string | null,
  has: (op: Operation) => boolean,
  canReadTask = false,
  sop = unavailable,
) {
  const canAck =
    card.category.code === 'HANDOVER' &&
    !card.handoverAckedAt &&
    recipient === requestContext.requireSubject().membershipId &&
    has('memo.handover.ack');
  const canConvertToAction =
    !card.actionItemId && !!memoTaskType(card.category.code) && has('memo.convert');
  return {
    id: card.id,
    category_id: card.categoryId,
    ...presentTags(tags),
    free_keywords: card.freeKeywords,
    risk_level: card.riskLevel,
    summary: card.summary,
    routing_target: card.routingTarget,
    action_item_id: canReadTask ? card.actionItemId : null,
    canConvertToAction,
    allowed_operations: [
      ...(sop.canPromoteToSop ? ['sop.promote'] : []),
      ...(canAck ? ['memo.handover.ack'] : []),
      ...(canConvertToAction ? ['memo.convert'] : []),
    ],
    is_pinned: pinned(card.category.code, card.riskLevel),
    canAck,
    ...sop,
    handover_acked_at: card.handoverAckedAt,
    is_manual_classified: card.isManualClassified,
    extracted_entities: card.extractedEntities,
  };
}

@Injectable()
export class MemoReader {
  constructor(
    private readonly db: PrismaService,
    private readonly reader: ActionReader,
    private readonly access: AuthorizationService,
    private readonly tags: TagRelationsService,
    private readonly evidence: Evidence,
  ) {}

  private async read(input: MemoQuery, id?: string) {
    const actor = requestContext.requireSubject();
    const user = actor.membershipId;
    const has = await currentPermissions(this.db);
    const op = memoReads.find(has);
    if (!op) denied();
    const plan = await this.access.scope(this.db, actor, op);
    const scoped = await this.db.scopedStoreIds(plan);
    if (input.store_id && !scoped.includes(input.store_id))
      return rejectStoreAccess(this.db, [input.store_id]);
    const stores = input.store_id ? [input.store_id] : scoped;
    const ownStores = has('memo.own.read') ? stores : [];
    const managedStores = has('memo.managed.read') ? stores : [];
    const floorStores = has('memo.handover.read') ? stores : [];
    const resource = 'memos:' + digest({ ...input, cursor: undefined });
    let cursor = input.cursor ? parse(position, decodeCursor(resource, input.cursor)) : undefined;
    const visible: Prisma.MemoCardWhereInput = {
      categoryId: input.category_id,
      category: { workstream: 'A' },
      OR: [
        { category: { code: 'HANDOVER' }, memo: { storeId: { in: floorStores } } },
        {
          category: { code: { notIn: ['HANDOVER', 'OTHER'] } },
          memo: { storeId: { in: managedStores } },
        },
        {
          category: { code: { not: 'HANDOVER' } },
          memo: { storeId: { in: ownStores }, creatorMembershipId: user },
        },
      ],
    };
    const authorized: Prisma.VoiceMemoWhereInput[] = [{ cards: { some: visible } }];
    // Only the author can see pending, failed or empty extractions. Card
    // filters must not let the author or another reader probe hidden cards.
    if (!input.category_id && !input.tag_item_id)
      authorized.push({ creatorMembershipId: user, storeId: { in: ownStores } });

    const rows: Row[] = [];
    // Only a visible redline card in the filtered result can move a memo
    // into the first group. Each group has its own keyset position.
    const redline: Prisma.MemoCardWhereInput = {
      AND: [visible, { category: { code: 'COMPLAINT' }, riskLevel: 'FOOD_SAFETY_REDLINE' }],
    };
    for (const first of cursor?.pinned === false ? [false] : [true, false]) {
      if (rows.length > input.limit) break;
      const take = input.limit + 1 - rows.length;
      const tagged = input.tag_item_id
        ? await this.db.reportPageIds({
            type: 'MEMO_CARD',
            tagItemId: input.tag_item_id,
            categoryId: input.category_id,
            from: input.from,
            to: input.to,
            after: cursor,
            pinned: first,
            stores,
            floorStores,
            ownStores,
            managedStores,
            take,
          })
        : undefined;
      if (!tagged || tagged.length) {
        const batch: Row[] = await this.db.voiceMemo.findMany({
          where: {
            id: tagged ? { in: tagged.map((row) => row.id) } : id,
            storeId: { in: stores },
            createdAt: { gte: input.from, lte: input.to },
            OR: authorized,
            AND: before(cursor),
            cards: tagged ? undefined : first ? { some: redline } : { none: redline },
          },
          include: {
            cards: {
              where: visible,
              include: { category: { select: { code: true } } },
              orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
            },
          },
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
          take,
        });
        if (input.tag_item_id) {
          // Trim siblings only within this bounded page of matching parents.
          const ids = batch.flatMap((row) => row.cards.map((card) => card.id));
          const matched = new Set(await this.tags.filter('MEMO_CARD', input.tag_item_id, ids));
          for (const row of batch) {
            const cards = row.cards.filter((card) => matched.has(card.id));
            if (cards.length && hasPinned({ ...row, cards }) === first)
              rows.push({ ...row, cards });
          }
        } else rows.push(...batch);
      }
      cursor = undefined;
    }
    const page = rows.slice(0, input.limit);
    const last = page[page.length - 1];
    const fields = await detailFields(
      this.db,
      { has, stores: new Set(scoped) },
      'MEMO_CARD',
      page.flatMap((row) => row.cards.filter((card) => card.category.code === 'COMPLAINT')),
    );
    const linked = await this.reader.linked(
      page.flatMap((r) => r.cards.map((c) => c.actionItemId)),
    );
    const tags = await readHistoricalTags(
      this.db,
      'MEMO_CARD',
      page.flatMap((row) => row.cards.map((card) => card.id)),
    );
    return {
      items: page.map((row) => ({
        id: row.id,
        store_id: row.storeId,
        created_at: row.createdAt,
        ai_status: row.aiStatus,
        ai_batch_started_at: row.aiBatchStartedAt,
        creator_name_snapshot: row.creatorNameSnapshot,
        ...(row.creatorMembershipId === user && ownStores.includes(row.storeId)
          ? { content_text: row.contentText, keys: z.array(z.string()).parse(row.imageUrls) }
          : {}),
        cards: row.cards
          .map((card) => ({
            ...presentCard(
              card,
              tags.get(card.id) ?? [],
              row.handoverTargetMembershipId,
              has,
              linked.has(card.actionItemId ?? ''),
              fields.get(card.id),
            ),
          }))
          .sort((a, b) => Number(b.is_pinned) - Number(a.is_pinned)),
      })),
      next_cursor:
        rows.length > input.limit
          ? encodeCursor(resource, {
              createdAt: last.createdAt,
              id: last.id,
              pinned: hasPinned(last),
            })
          : null,
    };
  }

  private async page(input: MemoQuery, id?: string) {
    const page = await this.db.$transaction(
      async () => {
        if (id) {
          const memo = await this.db.voiceMemo.findFirstOrThrow({
            where: { id },
            select: { storeId: true },
          });
          return this.read({ ...input, store_id: memo.storeId }, id);
        }
        return this.read(input);
      },
      { isolationLevel: 'RepeatableRead' },
    );
    // Sign only the author's keys from the authorized snapshot, outside the transaction.
    const items = await Promise.all(
      page.items.map(async ({ keys, ...item }) => {
        if (!keys) return item;
        const images = await this.evidence.read('MEMO', keys, item.id, !id);
        return { ...item, images };
      }),
    );
    return { items, next_cursor: page.next_cursor };
  }

  list(input: MemoQuery) {
    return this.page(input);
  }

  async detail(id: string) {
    const { items } = await this.page({ limit: 1 }, id);
    if (!items.length) throw new NotFoundException('未找到记事');
    return items[0];
  }
}
