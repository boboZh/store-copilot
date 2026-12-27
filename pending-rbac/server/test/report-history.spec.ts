import { requestContext } from '../src/common/context/request-context';
import { PrismaService } from '../src/infra/prisma/prisma.service';
import { ActionReader } from '../src/modules/actions/action-reader';
import { copyTags } from '../src/modules/actions/copy-tags';
import { InspectionReader } from '../src/modules/inspections/inspection-reader';
import { MemoReader } from '../src/modules/memos/memo-reader';
import { TagRelationsService } from '../src/modules/tags/tag-relations.service';

const asReader = (read: () => Promise<void>) =>
  requestContext.runForTenant('tenant', read, 'reader');
const batch = new Date('2026-12-23T15:20:00Z');
const report = {
  id: 'report',
  storeId: 'shop',
  createdAt: new Date('2026-12-21T00:00:00Z'),
  aiBatchStartedAt: batch,
  imageUrls: [],
};
const links = [
  {
    bizId: 'card',
    tagItemId: 'a',
    tagNameSnapshot: '原名',
    tagItem: { id: 'a', name: '已改名', status: 'DISABLED' },
  },
  {
    bizId: 'card',
    tagItemId: 'b',
    tagNameSnapshot: null,
    tagItem: { id: 'b', name: '存量名称', status: 'DISABLED' },
  },
];
const expectedTags = {
  tag_item_ids: ['a', 'b'],
  tag_items: [
    { id: 'a', name: '原名' },
    { id: 'b', name: '存量名称' },
  ],
};

function fixture() {
  const db = {
    inTransaction: true,
    $transaction: (read: () => Promise<unknown>) => read(),
    bizTagRelation: { findMany: jest.fn().mockResolvedValue(links), createMany: jest.fn() },
    voiceMemo: { findFirstOrThrow: async () => report, findMany: jest.fn() },
    inspectionSession: { findMany: jest.fn() },
    inspectionCard: { findMany: jest.fn(), findFirstOrThrow: jest.fn() },
    actionItem: { findFirstOrThrow: jest.fn() },
  };
  const prisma = db as unknown as PrismaService;
  const tags = new TagRelationsService(prisma, {} as never);
  return { db, prisma, tags };
}

it('reads just the visible memo page in one batch and uses persisted tags for manual cards', () =>
  asReader(async () => {
    const { db, prisma, tags } = fixture();
    const access = { memoScope: async () => ({ stores: ['shop'], where: {} }) };
    const reader = new MemoReader(prisma, access as never, tags, {} as never);
    const card = { id: 'card', category: { code: 'OTHER' }, isManualClassified: true };
    const row = { ...report, cards: [card, { ...card, id: 'second' }] };
    db.voiceMemo.findMany
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([row, { ...report, cards: [{ ...card, id: 'next-page' }] }])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([row]);
    const page = await reader.list({ limit: 1 });
    expect(db.bizTagRelation.findMany).toHaveBeenCalledTimes(1);
    expect(db.bizTagRelation.findMany.mock.calls[0][0]).toEqual({
      where: { bizType: 'MEMO_CARD', bizId: { in: ['card', 'second'] } },
      select: {
        bizId: true,
        tagItemId: true,
        tagNameSnapshot: true,
        tagItem: { select: { name: true } },
      },
      orderBy: { tagItemId: 'asc' },
    });
    const expected = {
      ai_batch_started_at: batch,
      cards: [expectedTags, { tag_item_ids: [], tag_items: [] }],
    };
    expect(page.items[0]).toMatchObject(expected);
    await expect(reader.detail(report.id)).resolves.toMatchObject(expected);
    await expect(reader.card(card as never, null, false)).resolves.toMatchObject(expectedTags);
  }));

it('returns ordered target snapshots and the retry batch on inspection reads', () =>
  asReader(async () => {
    const { db, prisma, tags } = fixture();
    const card = {
      id: 'card',
      targets: [
        { userId: 'one', userNameSnapshot: '甲' },
        { userId: 'two', userNameSnapshot: '乙' },
      ],
    };
    const stores = new Set(['shop']);
    const access = {
      storePermissions: async () => ({ allowed: stores, supervised: stores }),
      owned: async () => report,
    };
    const redis = { getJson: async () => null, setJson: async () => true };
    const reader = new InspectionReader(prisma, redis as never, access as never, tags, {} as never);
    db.inspectionSession.findMany.mockResolvedValue([{ ...report, cards: [card] }]);
    db.inspectionCard.findMany.mockResolvedValue([card]);
    db.inspectionCard.findFirstOrThrow.mockResolvedValue(card);
    const expectedCard = {
      ...expectedTags,
      target_user_ids: ['one', 'two'],
      target_people: [
        { user_id: 'one', name: '甲' },
        { user_id: 'two', name: '乙' },
      ],
    };
    const expected = { ai_batch_started_at: batch, cards: [expectedCard] };
    expect((await reader.list({ limit: 1 })).items[0]).toMatchObject(expected);
    await expect(reader.detail(report.id)).resolves.toMatchObject(expected);
    await expect(reader.card(report.id, card.id)).resolves.toMatchObject(expectedCard);
    expect(db.inspectionCard.findFirstOrThrow.mock.calls[0][0].include.targets).toEqual({
      select: { userId: true, userNameSnapshot: true },
      orderBy: { userId: 'asc' },
    });
  }));

it('keeps action tags behind participant checks and suppresses disabled suffixes in history', () =>
  asReader(async () => {
    const { db, prisma, tags } = fixture();
    const access = { requireStore: jest.fn() };
    const files = { images: async () => [] };
    const reader = new ActionReader(prisma, access as never, files as never);
    const action = { id: 'action', storeId: 'shop', status: 'DONE' };
    db.actionItem.findFirstOrThrow
      .mockResolvedValueOnce(action)
      .mockResolvedValueOnce({ ...action, assigneeUserId: 'reader' });
    await expect(reader.detail(action.id)).rejects.toMatchObject({ status: 403 });
    expect(db.bizTagRelation.findMany).not.toHaveBeenCalled();
    db.bizTagRelation.findMany.mockResolvedValueOnce(
      links.map((link) => ({ ...link, bizId: action.id })),
    );
    await expect(reader.detail(action.id)).resolves.toMatchObject(expectedTags);
    expect(db.bizTagRelation.findMany.mock.calls[0][0].where).toEqual({
      bizType: 'ACTION_ITEM',
      bizId: { in: [action.id] },
    });
    await expect(tags.history('MEMO_CARD', 'card')).resolves.toMatchObject([
      { name: '原名', display_name: '原名' },
      { name: '存量名称', display_name: '存量名称' },
    ]);
  }));

it.each(['MEMO_CARD', 'INSPECTION_CARD'] as const)(
  'copies %s snapshots to actions and leaves nulls to the insert trigger',
  (type) =>
    asReader(async () => {
      const { db, prisma } = fixture();
      await copyTags(prisma, type, 'card', 'action');
      expect(db.bizTagRelation.findMany).toHaveBeenCalledWith({
        where: { bizType: type, bizId: 'card' },
        select: { tagItemId: true, tagNameSnapshot: true },
      });
      const target = { tenantId: 'tenant', bizType: 'ACTION_ITEM', bizId: 'action' };
      expect(db.bizTagRelation.createMany).toHaveBeenCalledWith({
        data: [
          { ...target, tagItemId: 'a', tagNameSnapshot: '原名' },
          { ...target, tagItemId: 'b', tagNameSnapshot: null },
        ],
      });
    }),
);

it('retains existing inspection relations on edit without bypassing tag validation', () =>
  asReader(async () => {
    const { db } = fixture();
    const count = jest.fn().mockResolvedValueOnce(2).mockResolvedValueOnce(1);
    const prisma = {
      ...db,
      inspectionCard: { findUniqueOrThrow: async () => ({ categoryId: 'category' }) },
      tagCategory: { findUniqueOrThrow: async () => ({ workstream: 'B' }) },
      tagItem: { count },
    } as unknown as PrismaService;
    const tags = new TagRelationsService(prisma, {} as never);
    await tags.attach('INSPECTION_CARD', 'card', ['a', 'b']);
    const target = { tenantId: 'tenant', bizType: 'INSPECTION_CARD', bizId: 'card' };
    expect(db.bizTagRelation.createMany).toHaveBeenCalledWith({
      data: [
        { ...target, tagItemId: 'a' },
        { ...target, tagItemId: 'b' },
      ],
      skipDuplicates: true,
    });
    await expect(tags.attach('INSPECTION_CARD', 'card', ['a', 'x'])).rejects.toMatchObject({
      status: 400,
    });
    expect(db.bizTagRelation.createMany).toHaveBeenCalledTimes(1);
  }));
