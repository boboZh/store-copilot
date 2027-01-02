import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { z } from 'zod';
import { requestContext } from '../../common/context/request-context';
import { PrismaService } from '../../infra/prisma/prisma.service';
import { ActionReader } from '../actions/action-reader';
import { participant } from '../actions/action-access';
import { sourceStores } from '../actions/action-sources';
import {
  Confirmations,
  CreationAdapter,
  staleConfirmation as stale,
} from '../actions/confirmations';
import { sopPayload } from '../actions/confirmation-input';
import { project } from '../memos/report-work';
import { parse, uuid } from '../organization/inputs';
import { AuthorizationService } from '../permissions/store-access.service';
import { currentPermissions } from '../permissions/candidate-source';
import { denied, outsideScope } from '../permissions/authorization-errors';
import { readHistoricalTags } from '../tags/tag-history';
import { aggregate, Event } from './frequency';
import { sopScope } from './scope';
import { authorizedRows } from './suggestions';

type Input = z.output<typeof sopPayload>;
export function confirmedPromotion(raw: unknown) {
  const { confirmation_id, ...payload } = parse(
    z.object({ confirmation_id: uuid }).passthrough(),
    raw,
  );
  return { confirmation_id, payload: parse(sopPayload, payload) };
}

async function one(db: PrismaService, input: Extract<Input, { biz_id: string }>) {
  const has = await currentPermissions(db);
  let cardId = input.biz_id;
  let fixId: string | undefined, fixStore: string | undefined, revision: bigint | undefined;
  if (input.biz_type === 'ACTION_ITEM') {
    const action = await db.actionItem.findFirst({ where: { id: input.biz_id } });
    if (!action) throw new NotFoundException();
    if (!has('action.read') || !participant(action) || action.actionType !== 'COMPLIANCE_FIX')
      denied('BUSINESS_CONDITION_DENIED');
    const complaint =
      action.sourceType === 'MEMO' && action.sourceId
        ? await db.memoCard.findFirst({
            where: { id: action.sourceId, category: { workstream: 'A', code: 'COMPLAINT' } },
            select: { id: true },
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
        promoted: action.promotedSopId,
        revision: action.revision,
      };
    fixId = action.id;
    fixStore = action.storeId;
    revision = action.revision;
    cardId = complaint.id;
  }
  const card = await db.memoCard.findFirst({
    where: { id: cardId, category: { workstream: 'A', code: 'COMPLAINT' } },
    include: { memo: { select: { storeId: true, creatorMembershipId: true } } },
  });
  if (!card) throw new NotFoundException();
  if (fixId) {
    if (card.actionItemId !== fixId || card.memo.storeId !== fixStore) stale();
  } else if (
    (!has('memo.managed.read') ||
      (requestContext.requireSubject().platform?.self &&
        card.memo.creatorMembershipId !== requestContext.requireSubject().membershipId)) &&
    !(
      has('memo.own.read') &&
      card.memo.creatorMembershipId === requestContext.requireSubject().membershipId
    )
  )
    denied();
  return {
    event: {
      biz_type: 'MEMO_CARD',
      biz_id: card.id,
      store_id: card.memo.storeId,
      occurred_at: card.createdAt.toISOString(),
    } satisfies Event,
    categoryId: card.categoryId,
    promoted: card.promotedSopId,
    revision,
  };
}

async function resolve(db: PrismaService, auth: AuthorizationService, input: Input) {
  if ('biz_id' in input) {
    const { event, categoryId, promoted, revision } = await one(db, input);
    const historical = await readHistoricalTags(db, event.biz_type, [event.biz_id]);
    return {
      events: [event],
      categoryId,
      promoted,
      revision,
      tags: historical.get(event.biz_id) ?? [],
      from: event.occurred_at,
      to: event.occurred_at,
    };
  }
  const scope = await sopScope(db, auth, 'sop.frequency.read');
  const [group] = await aggregate(db, scope.stores, { tag_item_id: input.tag_item_id });
  if (!group || group.alert.version !== input.version) stale();
  return {
    ...group,
    promoted: null,
    revision: undefined,
    tags: [{ id: input.tag_item_id, name: group.alert.tag_name }],
  };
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

@Injectable()
export class Promotion {
  constructor(
    private readonly db: PrismaService,
    private readonly auth: AuthorizationService,
    private readonly confirmations: Confirmations,
    private readonly reader: ActionReader,
  ) {
    confirmations.register('sop.promote', (input) => {
      if (input.operation !== 'sop.promote') throw new BadRequestException();
      return this.adapter(input.payload);
    });
  }
  async submit({ confirmation_id, payload }: ReturnType<typeof confirmedPromotion>) {
    const ids = await this.confirmations.commit(confirmation_id, {
      operation: 'sop.promote',
      source_id: 'biz_id' in payload ? payload.biz_id : null,
      payload,
    });
    return project(ids, () => this.reader.detail(ids[0]));
  }
  private adapter(input: Input): CreationAdapter {
    const { membershipId, tenantId } = requestContext.requireSubject();
    const db = this.db;
    let source: Awaited<ReturnType<typeof resolve>>;
    return {
      access: async () => {
        source = await resolve(db, this.auth, input);
        return stores(source.events);
      },
      committedStores: async (_, ids) => {
        if (ids.length !== 1) stale();
        const scope = await sopScope(db, this.auth, 'sop.read');
        if ('biz_id' in input) {
          if ((await one(db, input)).promoted !== ids[0]) stale();
        } else if (!scope.has('sop.frequency.read')) denied();
        const [row] = await authorizedRows(db, scope, ids);
        if (!row.sopSnapshot) outsideScope();
        return sourceStores(row);
      },
      draft: async () => {
        if (source.promoted) stale();
        const { events, categoryId, tags, from, to } = source;
        const { title, description } = input;
        // The rolling upper bound advances between reads. The version binds the full
        // event set and rules, while the committed snapshot records the actual end.
        return {
          version: { ...source, to: undefined },
          items: [
            {
              action_type: 'SOP_SUGGESTION',
              title,
              description,
              deadline_at: null,
              source_ids: [...new Set(events.map((e) => e.biz_id))],
              assignee_membership_id: membershipId,
              reviewer_membership_id: membershipId,
            },
          ],
          write: async ([roles]) => {
            const action = await db.actionItem.create({
              data: {
                tenantId,
                storeId: events[0].store_id,
                categoryId,
                actionType: 'SOP_SUGGESTION',
                title,
                description,
                sourceType: 'MANUAL',
                sourceId: null,
                status: 'TODO',
                riskLevel: 'NEUTRAL',
                ...roles,
                sopSnapshot: {
                  sources: events,
                  tags,
                  from,
                  to,
                  store_count: stores(events).length,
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
            return [action.id];
          },
        };
      },
    };
  }
}
