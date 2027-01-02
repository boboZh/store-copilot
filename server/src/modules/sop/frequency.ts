import { ownTask } from './scope';
import { rejectStoreAccess } from '../permissions/store-access.service';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { requestContext } from '../../common/context/request-context';
import { PrismaService } from '../../infra/prisma/prisma.service';
import { shanghaiTime } from '../../common/time/shanghai';
import { decodeCursor, encodeCursor, parse, query, uuid } from '../organization/inputs';
import { openStatuses } from '../transfers/transfer-inputs';
import { verifiedSources } from '../actions/action-sources';
import { digest } from '../actions/confirmations';

const timestamp = z.string().datetime({ offset: true }).pipe(z.coerce.date());
export const alertQuery = query
  .extend({
    store_id: uuid.optional(),
    category_id: uuid.optional(),
    tag_item_id: uuid.optional(),
    from: timestamp.optional(),
    to: timestamp.optional(),
  })
  .refine((q) => !q.from || !q.to || q.from <= q.to);
type Filters = Omit<z.output<typeof alertQuery>, 'limit' | 'cursor'>;
export type Event = {
  biz_type: 'MEMO_CARD' | 'ACTION_ITEM';
  biz_id: string;
  store_id: string;
  occurred_at: string;
};

export function latestFirst(a: Event, b: Event) {
  return (
    b.occurred_at.localeCompare(a.occurred_at) ||
    a.biz_id.localeCompare(b.biz_id) ||
    a.biz_type.localeCompare(b.biz_type)
  );
}

// Evaluate the pause and restart boundary over the full authorized scope, before filters.
async function reviewBoundaries(
  db: PrismaService,
  stores: Set<string>,
  tagIds: string[],
  from: Date,
) {
  const bounds = new Map<string, number>();
  if (!tagIds.length) return bounds;
  let after: string | undefined;
  while (true) {
    const rows = await db.actionItem.findMany({
      where: {
        id: after ? { gt: after } : undefined,
        ...ownTask(),
        actionType: 'SOP_SUGGESTION',
        storeId: { in: [...stores] },
        OR: [
          { status: { in: openStatuses } },
          { logs: { some: { logType: { in: ['APPROVE', 'CLOSE'] }, createdAt: { gte: from } } } },
        ],
      },
      orderBy: { id: 'asc' },
      take: 200,
      select: {
        id: true,
        storeId: true,
        sopSnapshot: true,
        actionType: true,
        sourceType: true,
        sourceId: true,
        status: true,
        logs: {
          where: { logType: { in: ['APPROVE', 'CLOSE'] } },
          orderBy: { createdAt: 'desc' },
          take: 1,
          select: { createdAt: true },
        },
      },
    });
    const times = new Map<string, number>();
    const sources = await verifiedSources(db, rows);
    for (const row of rows) {
      if (!sources.get(row.id)?.every((id) => stores.has(id))) continue;
      times.set(
        row.id,
        openStatuses.includes(row.status) ? Infinity : (row.logs[0]?.createdAt.getTime() ?? 0),
      );
    }
    if (times.size) {
      const links = await db.bizTagRelation.findMany({
        where: {
          bizType: 'ACTION_ITEM',
          bizId: { in: [...times.keys()] },
          tagItemId: { in: tagIds },
        },
        select: { bizId: true, tagItemId: true },
      });
      for (const { bizId, tagItemId } of links)
        bounds.set(tagItemId, Math.max(bounds.get(tagItemId) ?? 0, times.get(bizId)!));
    }
    if (rows.length < 200) break;
    after = rows[rows.length - 1].id;
  }
  return bounds;
}

export async function aggregate(
  db: PrismaService,
  stores: Set<string>,
  filter: Filters = {},
  now = new Date(),
) {
  if (filter.store_id && !stores.has(filter.store_id))
    return rejectStoreAccess(db, [filter.store_id]);
  const rules = (await db.tenantRule.findFirst({
    select: { sopDays: true, sopStores: true, sopCount: true },
  })) ?? { sopDays: 30, sopStores: 2, sopCount: 3 };
  const midnight = Date.parse(shanghaiTime(now).slice(0, 10) + 'T00:00:00+08:00');
  // Valid Int32 day counts can exceed both Date and PostgreSQL's timestamp range.
  // Bound the lookback at the first four-digit AD year used in event timestamps.
  const from = new Date(
    Math.max(
      Date.parse('0001-01-01T00:00:00Z'),
      midnight - (rules.sopDays - 1) * 86400000,
      filter.from?.getTime() ?? -Infinity,
    ),
  );
  const to = new Date(Math.min(now.getTime(), filter.to?.getTime() ?? Infinity));
  const storeId = filter.store_id ?? { in: [...stores] };
  const common = {
    categoryId: filter.category_id,
    createdAt: { gte: from, lte: to },
    promotedSopId: null,
  };
  const cards = await db.memoCard.findMany({
    where: {
      ...common,
      memo: {
        storeId,
        ...(requestContext.hasSubject() &&
          requestContext.requireSubject().platform?.self && {
            creatorMembershipId: requestContext.requireSubject().membershipId,
          }),
      },
      category: { workstream: 'A', code: 'COMPLAINT' },
      OR: [{ actionItemId: null }, { actionItem: { promotedSopId: null } }],
    },
    select: { id: true, createdAt: true, memo: { select: { storeId: true } } },
  });
  // The time and tags of a converted complaint always come from the original card.
  const fixes = await db.actionItem.findMany({
    where: {
      ...common,
      storeId,
      ...ownTask(),
      actionType: 'COMPLIANCE_FIX',
      sourceMemoCards: { none: { category: { workstream: 'A', code: 'COMPLAINT' } } },
    },
    select: { id: true, createdAt: true, storeId: true },
  });
  const groups = new Map<string, { name: string; categoryId: string; events: Event[] }>();
  async function collect(biz_type: Event['biz_type'], rows: typeof fixes) {
    for (let offset = 0; offset < rows.length; offset += 1000) {
      const batch = new Map(rows.slice(offset, offset + 1000).map((r) => [r.id, r]));
      const links = await db.bizTagRelation.findMany({
        where: {
          bizType: biz_type,
          bizId: { in: [...batch.keys()] },
          tagItemId: filter.tag_item_id,
        },
        select: {
          bizId: true,
          tagItemId: true,
          tagItem: { select: { name: true, categoryId: true } },
        },
      });
      for (const { bizId, tagItemId, tagItem } of links) {
        const row = batch.get(bizId)!;
        const group = groups.get(tagItemId) ?? { ...tagItem, events: [] as Event[] };
        group.events.push({
          biz_type,
          biz_id: bizId,
          store_id: row.storeId,
          occurred_at: row.createdAt.toISOString(),
        });
        groups.set(tagItemId, group);
      }
    }
  }
  await collect(
    'MEMO_CARD',
    cards.map((c) => ({ ...c, storeId: c.memo.storeId })),
  );
  await collect('ACTION_ITEM', fixes);
  const bounds = await reviewBoundaries(db, stores, [...groups.keys()], from);
  const result = [];
  for (const [tag_item_id, group] of groups) {
    const after = bounds.get(tag_item_id) ?? -Infinity;
    const events = group.events.filter((e) => Date.parse(e.occurred_at) > after).sort(latestFirst);
    const store_count = new Set(events.map((e) => e.store_id)).size;
    if (store_count < rules.sopStores || events.length < rules.sopCount) continue;
    const start = new Date(Math.max(from.getTime(), after + 1)).toISOString();
    // Do not include a moving "now" in the version. A new event changes the set.
    const version = createHash('sha256')
      .update(JSON.stringify([requestContext.requireTenant(), tag_item_id, rules, start, events]))
      .digest('hex');
    const alert = {
      tag_item_id,
      tag_name: group.name,
      version,
      store_count,
      hit_count: events.length,
    };
    result.push({ alert, events, categoryId: group.categoryId, from: start, to: to.toISOString() });
  }
  return result.sort((a, b) => a.alert.tag_item_id.localeCompare(b.alert.tag_item_id));
}

export async function alerts(
  db: PrismaService,
  stores: Set<string>,
  input: z.output<typeof alertQuery>,
) {
  const resource = 'sop-alerts:' + digest({ ...input, cursor: undefined });
  const after = input.cursor ? parse(uuid, decodeCursor(resource, input.cursor)) : '';
  const rows = (await aggregate(db, stores, input))
    .map((g) => g.alert)
    .filter((a) => a.tag_item_id > after);
  const items = rows.slice(0, input.limit);
  return {
    items,
    next_cursor:
      rows.length > input.limit
        ? encodeCursor(resource, items[items.length - 1].tag_item_id)
        : null,
  };
}
