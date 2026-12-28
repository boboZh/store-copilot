import { ActionItem, Prisma } from '@prisma/client';
import { z } from 'zod';
import { Models } from '../../infra/prisma/prisma.service';
import type { TaskScope } from './action-access';

type Source = Pick<
  ActionItem,
  'storeId' | 'sopSnapshot' | 'actionType' | 'sourceType' | 'sourceId'
>;
const uuid = z.string().uuid().toLowerCase();
const timestamp = z.string().datetime({ offset: true }).pipe(z.coerce.date());
const snapshot = z.object({
  sources: z
    .array(
      z.object({
        biz_type: z.enum(['MEMO_CARD', 'ACTION_ITEM']),
        biz_id: uuid,
        store_id: uuid,
        occurred_at: timestamp,
      }),
    )
    .nonempty(),
  from: timestamp,
  to: timestamp,
  tags: z.array(z.object({ id: uuid, name: z.string().min(1) })),
  store_count: z.number().int().positive(),
  hit_count: z.number().int().positive(),
});
type Event = z.output<typeof snapshot>['sources'][number];

function parseSources(task: Source) {
  const events = new Map<string, Event>();
  if (task.sopSnapshot === null) {
    if (task.actionType === 'SOP_SUGGESTION' && task.sourceType !== 'INSPECTION') return;
    return { stores: [task.storeId], events };
  }
  if (
    task.actionType !== 'SOP_SUGGESTION' ||
    task.sourceType !== 'MANUAL' ||
    task.sourceId !== null
  )
    return;
  const parsed = snapshot.safeParse(task.sopSnapshot);
  if (!parsed.success) return;
  const { sources, from, to, store_count, hit_count } = parsed.data;
  const stores = new Set<string>();
  let latest = sources[0];
  for (const event of sources) {
    const key = event.biz_type + ':' + event.biz_id;
    if (events.has(key) || event.occurred_at < from || event.occurred_at > to) return;
    events.set(key, event);
    stores.add(event.store_id);
    const diff = event.occurred_at.getTime() - latest.occurred_at.getTime();
    if (diff > 0 || (diff === 0 && event.biz_id < latest.biz_id)) latest = event;
  }
  if (task.storeId !== latest.store_id || store_count !== stores.size || hit_count !== events.size)
    return;
  return { stores: [...new Set([task.storeId, ...stores])], events };
}

// Structural checks only. Access decisions also require the live links in verifiedSources.
export function sourceStores(task: Source) {
  return parseSources(task)?.stores ?? [];
}
export function covered(task: Source, scope: TaskScope, stores = sourceStores(task)) {
  return (
    stores.length > 0 &&
    (task.sopSnapshot === null || scope.has('sop.read')) &&
    stores.every((id) => scope.stores.has(id))
  );
}

const links = {
  id: true,
  promotedComplaints: {
    select: {
      id: true,
      createdAt: true,
      actionItemId: true,
      memo: { select: { storeId: true } },
      category: { select: { workstream: true, code: true } },
    },
  },
  promotedActions: {
    select: {
      id: true,
      createdAt: true,
      storeId: true,
      actionType: true,
      sourceType: true,
      sourceId: true,
      sourceMemoCards: {
        where: { category: { workstream: 'A', code: 'COMPLAINT' } },
        select: { id: true },
      },
    },
  },
} satisfies Prisma.ActionItemSelect;

function matches(
  row: Prisma.ActionItemGetPayload<{ select: typeof links }>,
  events: Map<string, Event>,
) {
  function consume(key: string, storeId: string, createdAt: Date) {
    const event = events.get(key);
    if (!event || event.store_id !== storeId || event.occurred_at.getTime() !== createdAt.getTime())
      return false;
    return events.delete(key);
  }
  const converted = new Map<string, { id: string; storeId: string }>();
  for (const card of row.promotedComplaints) {
    if (card.category.workstream !== 'A' || card.category.code !== 'COMPLAINT') return false;
    if (!consume('MEMO_CARD:' + card.id, card.memo.storeId, card.createdAt)) return false;
    if (card.actionItemId)
      converted.set(card.id, { id: card.actionItemId, storeId: card.memo.storeId });
  }
  for (const fix of row.promotedActions) {
    if (fix.actionType !== 'COMPLIANCE_FIX') return false;
    // A converted complaint has two promoted_sop_id links but only one event, the original card.
    if (fix.sourceMemoCards.length) {
      const [card] = fix.sourceMemoCards;
      if (
        fix.sourceMemoCards.length !== 1 ||
        fix.sourceType !== 'MEMO' ||
        fix.sourceId !== card.id ||
        converted.get(card.id)?.id !== fix.id ||
        converted.get(card.id)?.storeId !== fix.storeId
      )
        return false;
      converted.delete(card.id);
    } else if (!consume('ACTION_ITEM:' + fix.id, fix.storeId, fix.createdAt)) return false;
  }
  return events.size === 0 && converted.size === 0;
}

export async function verifiedSources(
  db: Models,
  tasks: (Source & { id: string })[],
  scope?: TaskScope,
) {
  const valid = new Map<string, string[]>();
  const pending = new Map<string, NonNullable<ReturnType<typeof parseSources>>>();
  for (const task of tasks) {
    const parsed = parseSources(task);
    if (!parsed || (scope && !covered(task, scope, parsed.stores))) continue;
    if (parsed.events.size) pending.set(task.id, parsed);
    else valid.set(task.id, parsed.stores);
  }
  if (!pending.size) return valid;
  // Both reverse relations use (tenantId, promotedSopId). Also reject omitted linked stores.
  const rows = await db.actionItem.findMany({
    where: { id: { in: [...pending.keys()] } },
    select: links,
  });
  for (const row of rows) {
    const { events, stores } = pending.get(row.id)!;
    if (matches(row, events)) valid.set(row.id, stores);
  }
  return valid;
}
