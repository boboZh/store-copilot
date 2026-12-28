import { requestContext } from '@/common/context/request-context';
import { digest } from '@/modules/actions/confirmations';
import { originalSelection } from '@/modules/memos/memo-actions';
import { MemoWriter } from '@/modules/memos/memo-writer';
import { TagRelationsService } from '@/modules/tags/tag-relations.service';

const tenantId = '00000000-0000-4000-8000-000000000001';
const storeId = 'store';

describe('memo conversion replay after work transfer', () => {
  const deadline = new Date('2026-12-25T23:59:00+08:00');
  const original = {
    assignee_membership_id: 'first',
    reviewer_membership_id: 'second',
    deadline_at: deadline,
    evidence_image_urls: [],
  };
  const receipt = { payload_hash: digest(original), action_ids: ['task'] };
  it('uses the initial confirmed pair regardless of transfer time or revision', () => {
    expect(originalSelection(receipt, original, 'task')).toEqual(['task']);
    for (const change of [{ assignee_membership_id: 'third' }, { reviewer_membership_id: 'third' }])
      expect(() => originalSelection(receipt, { ...original, ...change }, 'task')).toThrow();
  });
  it('binds replay to the original task, without consulting transfer history', () => {
    expect(() => originalSelection(receipt, original, 'other')).toThrow();
  });
  it('preserves unchanged assignments and rejects ambiguous history', () => {
    expect(() => originalSelection(null, original, 'task')).toThrow();
    expect(() =>
      originalSelection({ ...receipt, action_ids: ['task', 'second'] }, original, 'task'),
    ).toThrow();
  });
});

describe('new card keyword lock order', () => {
  it('counts each keyword once per card and orders the whole batch before writing', async () => {
    const createMany = jest.fn().mockResolvedValue({ count: 0 });
    const update = jest.fn();
    const db = { inTransaction: true, tagFreeKeyword: { createMany, update } };
    const tags = new TagRelationsService(
      ...([db, {}] as unknown as ConstructorParameters<typeof TagRelationsService>),
    );
    await requestContext.runForTenant(tenantId, () =>
      tags.countNewCardWords([
        { categoryId: 'b', freeKeywords: ['y', 'x', ' x '] },
        { categoryId: 'a', freeKeywords: ['y'] },
        { categoryId: 'b', freeKeywords: ['x'] },
      ]),
    );
    expect(createMany.mock.calls.map(([args]) => args.data[0])).toEqual([
      { tenantId, categoryId: 'a', keyword: 'y', hitCount: 1 },
      { tenantId, categoryId: 'b', keyword: 'x', hitCount: 2 },
      { tenantId, categoryId: 'b', keyword: 'y', hitCount: 1 },
    ]);
    expect(update.mock.calls.map(([args]) => args.data.hitCount.increment)).toEqual([1, 2, 1]);
  });

  it('acquires the store lock before counting any words on manual and AI loss cards', async () => {
    const events: string[] = [];
    const source = { id: 'id', storeId, handoverTargetMembershipId: null };
    const card = {
      categoryId: 'loss',
      tagItemIds: ['tag'],
      freeKeywords: ['x'],
      riskLevel: 'NEUTRAL' as const,
      summary: '损坏',
      category: '报损',
      tags: ['标签'],
    };
    const db = {
      inTransaction: true,
      store: {
        updateMany: async () => {
          events.push('store');
          return { count: 1 };
        },
      },
      memoCard: { create: async () => ({ id: 'card' }) },
      tagCategory: { findFirst: async () => ({ code: 'LOSS' }) },
      voiceMemo: { findFirstOrThrow: async () => source, updateMany: async () => ({ count: 1 }) },
      lossAlerts: async () => new Set(),
    };
    const tags = {
      attach: jest.fn(),
      countNewCardWords: (cards: unknown[]) => events.push('count-' + cards.length),
    };
    const writer = new MemoWriter(
      ...([db, tags] as unknown as ConstructorParameters<typeof MemoWriter>),
    );
    await requestContext.runForTenant(tenantId, async () => {
      await writer.create(source, card);
      await writer.accept(
        { tenantId, sourceId: source.id, stream: 'A', retryCount: 0 },
        { stream: 'A', cards: [card, card] },
        db as unknown as Parameters<MemoWriter['accept']>[2],
      );
    });
    expect(events).toEqual(['store', 'count-1', 'store', 'store', 'count-2']);
    expect(tags.attach.mock.calls).toEqual(Array(3).fill(['MEMO_CARD', 'card', ['tag']]));
  });
});
