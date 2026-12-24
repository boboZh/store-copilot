import { requestContext } from '../src/common/context/request-context';
import { PrismaService } from '../src/infra/prisma/prisma.service';
import { InspectionAccess } from '../src/modules/inspections/inspection-access';
import { InspectionReader } from '../src/modules/inspections/inspection-reader';
import { MemoReader } from '../src/modules/memos/memo-reader';
import { StoreAccessService } from '../src/modules/permissions/store-access.service';

const asReader = (work: () => Promise<void>) =>
  requestContext.runForTenant('tenant', work, 'reader');
const createdAt = new Date('2026-10-01T00:00:00Z');
const id = '11111111-1111-4111-8111-111111111111';

function fixture() {
  const db = {
    $transaction: jest.fn((read: () => Promise<unknown>) => read()),
    reportPageIds: jest.fn().mockResolvedValue([]),
    voiceMemo: { findMany: jest.fn().mockResolvedValue([]) },
    inspectionSession: { findMany: jest.fn().mockResolvedValue([]), findFirstOrThrow: jest.fn() },
    store: { findMany: jest.fn().mockResolvedValue([]) },
    region: { findMany: jest.fn().mockResolvedValue([]) },
    supervisorScope: { findMany: jest.fn().mockResolvedValue([]) },
    userStoreRole: { findMany: jest.fn().mockResolvedValue([]) },
    bizTagRelation: { findMany: jest.fn().mockResolvedValue([]) },
  };
  const prisma = db as unknown as PrismaService;
  const access = new StoreAccessService(prisma, {} as never);
  const current = jest.spyOn(access, 'current').mockResolvedValue({
    stores: new Map(['a', 'ab', 'b', 'c'].map((store) => [store, {}])),
    bindings: [
      { roleCode: 'STAFF', storeId: 'a' },
      { roleCode: 'PART_TIME', storeId: 'ab' },
      { roleCode: 'MANAGER', storeId: 'b' },
      { roleCode: 'DIRECTOR', storeId: 'a' },
    ],
    supervised: new Set(['c']),
  } as never);
  const tags = { filter: jest.fn() };
  const redis = { get: async () => null, set: async () => true, setJson: async () => true };
  const memos = new MemoReader(prisma, access, tags as never, {} as never);
  const inspections = new InspectionReader(
    prisma,
    redis as never,
    new InspectionAccess(prisma, access),
    tags as never,
    {} as never,
  );
  return { db, current, memos, inspections, tags };
}

it('reads membership once and keeps visibility, manager and regional grants store-specific', () =>
  asReader(async () => {
    const { db, current, memos } = fixture();
    const stores = ['a', 'ab', 'b', 'c'];
    const rows = stores.map((storeId) => ({
      storeId,
      creatorUserId: 'reader',
      imageUrls: [],
      cards: [{ id: storeId, category: { code: 'PREP' } }],
    }));
    db.voiceMemo.findMany.mockResolvedValueOnce([]).mockResolvedValueOnce(rows);
    db.store.findMany.mockResolvedValue(
      stores.map((id) => ({ id, region: { path: '/' + id + '/sub/' } })),
    );
    db.region.findMany.mockResolvedValue([{ id: 'north', path: '/a' }]);
    db.supervisorScope.findMany.mockResolvedValue([
      { scopeType: 'REGION', scopeId: 'north', userId: 'one' },
      { scopeType: 'STORE', scopeId: 'c', userId: 'reader' },
      { scopeType: 'STORE', scopeId: 'ab', userId: 'inactive' },
    ]);
    db.userStoreRole.findMany.mockResolvedValue([
      { roleCode: 'SUPERVISOR', userId: 'one' },
      { roleCode: 'SUPERVISOR', userId: 'reader' },
      { roleCode: 'MANAGER', storeId: 'b', userId: 'reader' },
    ]);
    const result = await memos.list({ limit: 10 });
    expect(current).toHaveBeenCalledTimes(1);
    for (const model of [db.store, db.region, db.supervisorScope, db.userStoreRole])
      expect(model.findMany).toHaveBeenCalledTimes(1);
    expect(db.userStoreRole.findMany.mock.calls[0][0].where).toMatchObject({
      status: 'ACTIVE',
      store: { status: 'ACTIVE', region: { status: 'ACTIVE' } },
    });
    expect(result.items.map((row) => row.cards[0].canConvertToAction)).toEqual([
      true,
      false,
      true,
      true,
    ]);
    expect(db.voiceMemo.findMany.mock.calls[0][0].include.cards.where).toMatchObject({
      category: { workstream: 'A' },
      OR: [
        { memo: { storeId: { in: ['a', 'ab', 'b'] } }, category: { code: 'HANDOVER' } },
        {
          memo: { storeId: { in: ['c', 'b'] } },
          category: { code: { notIn: ['HANDOVER', 'OTHER'] } },
        },
        { memo: { creatorUserId: 'reader' }, category: { code: { not: 'HANDOVER' } } },
      ],
    });
    await expect(memos.list({ limit: 1, store_id: 'outside' })).rejects.toMatchObject({
      status: 403,
    });
  }));

it('does not load any history when the tag index yields no authorized parents', () =>
  asReader(async () => {
    const { db, memos, inspections, tags } = fixture();
    const query = { limit: 5, tag_item_id: 'missing' };
    for (const reader of [memos, inspections]) {
      await expect(reader.list(query)).resolves.toEqual({ items: [], next_cursor: null });
    }
    expect(db.voiceMemo.findMany).not.toHaveBeenCalled();
    expect(db.inspectionSession.findMany).not.toHaveBeenCalled();
    expect(tags.filter).not.toHaveBeenCalled();
    expect(db.reportPageIds.mock.calls.map(([filter]) => [filter.type, filter.take])).toEqual([
      ['MEMO_CARD', 6],
      ['MEMO_CARD', 6],
      ['INSPECTION_CARD', 6],
    ]);
  }));

it('resumes the tagged pinned group and resets the cursor before reading ordinary matches', () =>
  asReader(async () => {
    const { db, memos, tags } = fixture();
    const red = { id: 'red', category: { code: 'COMPLAINT' }, riskLevel: 'FOOD_SAFETY_REDLINE' };
    const plain = { ...red, id: 'plain', riskLevel: 'NORMAL' };
    const ordinary = { id: 'later', createdAt, cards: [{ ...red, id: 'unmatched' }, plain] };
    db.reportPageIds
      .mockResolvedValueOnce([{ id }])
      .mockResolvedValueOnce([{ id: ordinary.id }])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ id: ordinary.id }]);
    db.voiceMemo.findMany
      .mockResolvedValueOnce([{ id, createdAt, cards: [red] }])
      .mockResolvedValue([ordinary]);
    tags.filter.mockResolvedValueOnce(['red']).mockResolvedValue(['plain']);
    const query = { limit: 1, tag_item_id: 'disabled' };
    const first = await memos.list(query);
    expect(first.items[0].cards[0].is_pinned).toBe(true);
    expect(first.next_cursor).toBeTruthy();
    const second = await memos.list({ ...query, cursor: first.next_cursor! });
    expect(second.items[0].cards).toMatchObject([{ id: 'plain', is_pinned: false }]);
    expect(second.next_cursor).toBeNull();
    expect(db.reportPageIds.mock.calls[2][0]).toMatchObject({
      after: { id, createdAt },
      pinned: true,
      tagItemId: 'disabled',
      take: 2,
    });
    expect(db.reportPageIds.mock.calls[3][0]).toMatchObject({ after: undefined, pinned: false });
    expect(db.voiceMemo.findMany.mock.calls[1][0].where.id).toEqual({ in: ['later'] });
  }));

it('limits inspection hydration to the authorized page and shares receipt scope with the summary', () =>
  asReader(async () => {
    const { db, inspections, tags } = fixture();
    db.reportPageIds.mockResolvedValueOnce([{ id }]).mockResolvedValueOnce([{ id, total: 7 }]);
    const row = {
      id,
      createdAt,
      imageUrls: [],
      cards: [{ id: 'keep', targets: [] }, { id: 'omit' }],
    };
    db.inspectionSession.findMany.mockResolvedValue([row]);
    db.inspectionSession.findFirstOrThrow.mockResolvedValue(row);
    tags.filter.mockResolvedValue(['keep']);
    const result = await inspections.list({
      limit: 2,
      tag_item_id: 'disabled',
      ai_status: 'CONFIRMED',
    });
    expect(result.items[0].cards).toMatchObject([{ id: 'keep' }]);
    expect(db.inspectionSession.findMany.mock.calls[0][0].where).toMatchObject({
      id: { in: [id] },
      supervisorUserId: 'reader',
      aiStatus: 'CONFIRMED',
    });
    expect(await inspections.summary()).toEqual({ count: 7, latest_id: id });
    const scope = { type: 'INSPECTION_CARD', stores: ['c', 'a'], supervised: ['c'] };
    expect(db.reportPageIds.mock.calls[0][0]).toMatchObject({
      ...scope,
      tagItemId: 'disabled',
      take: 3,
    });
    expect(db.reportPageIds.mock.calls[1][0]).toMatchObject({
      ...scope,
      status: 'PENDING_CONFIRM',
      count: true,
      take: 1,
    });
    await expect(inspections.list({ limit: 1, store_id: 'b' })).rejects.toMatchObject({
      status: 403,
    });
  }));
