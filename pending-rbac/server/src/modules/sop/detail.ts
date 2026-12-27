import { PrismaService } from '../../infra/prisma/prisma.service';
import { StoreAccessService } from '../permissions/store-access.service';
import { aggregate, Event } from './frequency';
import { covered } from './scope';

export const unavailable = {
  canPromoteToSop: false,
  hitHighFrequency: false,
  promotedSopId: null as string | null,
};

// The caller must first authorize the original detail. A visible card never grants
// access to the other stores represented by its suggestion.
export async function detailFields(
  db: PrismaService,
  access: StoreAccessService,
  storeId: string,
  type: Event['biz_type'],
  rows: { id: string; promotedSopId: string | null }[],
) {
  const fields = new Map<string, typeof unavailable>();
  if (!rows.length) return fields;
  const { supervised } = await access.current();
  if (!supervised.has(storeId)) return fields;
  const ids = rows.flatMap((r) => (r.promotedSopId ? [r.promotedSopId] : []));
  const visible = new Set(
    ids.length
      ? (
          await db.actionItem.findMany({
            where: { id: { in: ids }, actionType: 'SOP_SUGGESTION' },
            select: { id: true, storeId: true, sopSnapshot: true },
          })
        )
          .filter((r) => covered(r, supervised))
          .map((r) => r.id)
      : [],
  );
  const candidates = rows.filter((r) => !r.promotedSopId);
  const hits = new Set<string>();
  if (candidates.length) {
    const groups = await aggregate(db, supervised);
    for (const group of groups) for (const e of group.events) hits.add(e.biz_type + ':' + e.biz_id);
  }
  const originals = new Map<string, string>();
  if (type === 'ACTION_ITEM' && candidates.length) {
    const cards = await db.memoCard.findMany({
      where: {
        actionItemId: { in: candidates.map((r) => r.id) },
        category: { workstream: 'A', code: 'COMPLAINT' },
        memo: { storeId },
      },
      select: { id: true, actionItemId: true },
    });
    for (const card of cards) originals.set(card.actionItemId!, card.id);
  }
  for (const row of rows) {
    const original = originals.get(row.id);
    fields.set(row.id, {
      canPromoteToSop: !row.promotedSopId,
      promotedSopId: row.promotedSopId && visible.has(row.promotedSopId) ? row.promotedSopId : null,
      hitHighFrequency:
        !row.promotedSopId && hits.has(original ? 'MEMO_CARD:' + original : type + ':' + row.id),
    });
  }
  return fields;
}
