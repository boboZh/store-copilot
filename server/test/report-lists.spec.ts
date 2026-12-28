import { covered, sourceStores } from '../src/modules/actions/action-access';
import { randomUUID } from 'node:crypto';
import { actionQuery } from '../src/modules/actions/inputs';
const storeId = randomUUID();
const other = randomUUID();
const direct = {
  actionType: 'SOP_SUGGESTION',
  sourceType: 'INSPECTION',
  sourceId: null,
  storeId,
  sopSnapshot: null,
} as const;
const scope = { stores: new Set([storeId]), has: () => false };
it('direct inspection SOP keeps single-store visibility', () => {
  expect(covered(direct, scope)).toBe(true);
  expect(covered({ ...direct, storeId: other }, scope)).toBe(false);
});
it('cannot infer a single store from a missing or invalid promotion', () => {
  expect(covered({ ...direct, sourceType: 'MANUAL' }, scope)).toBe(false);
  expect(covered({ ...direct, sopSnapshot: { sources: [] } }, scope)).toBe(false);
});
it('deduplicates main store and includes all sources', () => {
  expect(
    sourceStores({
      ...direct,
      sourceType: 'MANUAL',
      sopSnapshot: {
        sources: [storeId, other, other].map((store_id, index) => ({
          store_id,
          biz_id: randomUUID(),
          biz_type: 'ACTION_ITEM',
          occurred_at: new Date(3000 - index * 1000).toISOString(),
        })),
        tags: [],
        from: new Date(1000).toISOString(),
        to: new Date(3000).toISOString(),
        hit_count: 3,
        store_count: 2,
      },
    }),
  ).toEqual([storeId, other]);
});
it('rejects caller supplied roles, arbitrary views and inverted ranges', () => {
  for (const q of [
    { role: 'admin' },
    { view: 'ALL' },
    { from: '2027-01-01T00:00:00Z', to: '2026-01-01T00:00:00Z' },
  ])
    expect(actionQuery.safeParse(q).success).toBe(false);
});
