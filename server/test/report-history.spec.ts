import { readHistoricalTags, presentTags } from '../src/modules/tags/tag-history';
import { requestContext } from '../src/common/context/request-context';
import { PrismaService } from '../src/infra/prisma/prisma.service';
import { copyTags } from '../src/modules/actions/copy-tags';
import { TagRelationsService } from '../src/modules/tags/tag-relations.service';

const asReader = (read: () => Promise<void>) =>
  requestContext.runForTenant('00000000-0000-4000-8000-000000000001', read);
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

it.each(['MEMO_CARD', 'INSPECTION_CARD', 'ACTION_ITEM'] as const)(
  'reads only visible %s tags in one batch with original names',
  (type) =>
    asReader(async () => {
      const { prisma, db } = fixture();
      const rows = await readHistoricalTags(prisma, type, ['card']);
      expect(presentTags(rows.get('card'))).toEqual(expectedTags);
      expect(db.bizTagRelation.findMany.mock.calls[0][0].where).toEqual({
        bizType: type,
        bizId: { in: ['card'] },
      });
      await readHistoricalTags(prisma, type, []);
      expect(db.bizTagRelation.findMany).toHaveBeenCalledTimes(1);
    }),
);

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
      const target = {
        tenantId: '00000000-0000-4000-8000-000000000001',
        bizType: 'ACTION_ITEM',
        bizId: 'action',
      };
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
    const target = {
      tenantId: '00000000-0000-4000-8000-000000000001',
      bizType: 'INSPECTION_CARD',
      bizId: 'card',
    };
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
