import { PrismaService } from '../../infra/prisma/prisma.service';
import { TaskScope } from '../actions/action-access';
import { taskDuties } from '../permissions/eligibility';
import { aggregate, Event } from './frequency';
import { verifiedSources } from '../actions/action-sources';

export const unavailable = {
  canPromoteToSop: false,
  hitHighFrequency: false,
  promotedSopId: null as string | null,
};

// The caller must first authorize the original detail. A visible card never grants
// access to the other stores represented by its suggestion.
export async function detailFields(
  db: PrismaService,
  scope: TaskScope,
  type: Event['biz_type'],
  rows: { id: string; promotedSopId: string | null }[],
) {
  const fields = new Map<string, typeof unavailable>();
  if (!rows.length) return fields;
  const { has, stores } = scope;
  const duties = taskDuties.SOP_SUGGESTION.PROMOTED;
  const canPromote =
    has('sop.promote') &&
    duties.execute.operations.every(has) &&
    duties.poolReview.operations.every(has);

  const ids = rows.flatMap((r) => (r.promotedSopId ? [r.promotedSopId] : []));
  const visible =
    ids.length && has('sop.read')
      ? await verifiedSources(
          db,
          await db.actionItem.findMany({
            where: { id: { in: ids }, actionType: 'SOP_SUGGESTION' },
            select: {
              id: true,
              storeId: true,
              sopSnapshot: true,
              sourceType: true,
              sourceId: true,
              actionType: true,
            },
          }),
          scope,
        )
      : new Map();
  const candidates = rows.filter((r) => !r.promotedSopId);
  const hits = new Set<string>();
  if (has('sop.frequency.read') && candidates.length) {
    const groups = await aggregate(db, stores);
    for (const group of groups) for (const e of group.events) hits.add(e.biz_type + ':' + e.biz_id);
  }
  const originals = new Map<string, string>();
  if (type === 'ACTION_ITEM' && hits.size) {
    const cards = await db.memoCard.findMany({
      where: {
        actionItemId: { in: candidates.map((r) => r.id) },
        category: { workstream: 'A', code: 'COMPLAINT' },
        memo: { storeId: { in: [...stores] } },
      },
      select: { id: true, actionItemId: true },
    });
    for (const card of cards) originals.set(card.actionItemId!, card.id);
  }
  for (const row of rows) {
    const original = originals.get(row.id);
    fields.set(row.id, {
      canPromoteToSop: canPromote && !row.promotedSopId,
      promotedSopId: row.promotedSopId && visible.has(row.promotedSopId) ? row.promotedSopId : null,
      hitHighFrequency:
        !row.promotedSopId && hits.has(original ? 'MEMO_CARD:' + original : type + ':' + row.id),
    });
  }
  return fields;
}
