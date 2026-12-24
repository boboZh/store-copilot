import { requestContext } from '@/common/context/request-context';
import { MemoActions } from '@/modules/memos/memo-actions';
import { MemoWriter } from '@/modules/memos/memo-writer';
import { TagRelationsService } from '@/modules/tags/tag-relations.service';

const tenantId = 'tenant';
const storeId = 'store';

describe('memo conversion replay after work transfer', () => {
  const deadline = new Date('2026-12-25T23:59:00+08:00');
  function fixture() {
    const card = {
      actionItemId: 'action',
      category: { code: 'EQUIPMENT' },
      memo: { storeId },
      summary: '维修',
    };
    const logs = jest
      .fn()
      .mockResolvedValue([
        { meta: { previousRevision: '10', from: { userId: 'second' } } },
        { meta: { previousRevision: '2', from: { userId: 'first' } } },
      ]);
    const db = {
      inTransaction: true,
      $transaction: (fn: () => unknown) => fn(),
      store: { updateMany: async () => ({ count: 1 }) },
      memoCard: { findFirstOrThrow: async () => card, findFirst: async () => card },
      actionItemLog: { findMany: logs },
      actionItem: {
        findFirstOrThrow: async () => ({
          id: 'action',
          title: card.summary,
          description: card.summary,
          assigneeUserId: 'third',
          creatorUserId: 'creator',
          originalDeadlineAt: deadline,
          evidenceImageUrls: [],
        }),
      },
    };
    const access = { memoCardWhere: async () => ({}) };
    const reader = { detail: jest.fn().mockResolvedValue({ id: 'action' }) };
    const actions = new MemoActions(
      ...([db, access, {}, reader] as unknown as ConstructorParameters<typeof MemoActions>),
    );
    const replay = (assignee: string, user = 'creator') =>
      requestContext.runForTenant(
        tenantId,
        () =>
          actions.create('card', {
            deadline_at: deadline,
            assignee_user_id: assignee,
            evidence_image_urls: [],
          }),
        user,
      );
    return { replay, logs, reader };
  }

  it('uses the earliest assignee revision, not timestamp order or current assignment', async () => {
    const { replay, logs, reader } = fixture();
    await expect(replay('first')).resolves.toEqual({ id: 'action' });
    expect(logs.mock.calls[0][0].where).toEqual({
      actionItemId: 'action',
      logType: 'TRANSFER',
      meta: { path: ['kind'], equals: 'ASSIGNEE' },
    });
    await expect(replay('third')).rejects.toMatchObject({ status: 409 });
    expect(reader.detail).toHaveBeenCalledTimes(1);
  });

  it('checks participation before reading any transfer history', async () => {
    const { replay, logs } = fixture();
    await expect(replay('first', 'former')).rejects.toMatchObject({ status: 403 });
    expect(logs).not.toHaveBeenCalled();
  });

  it('preserves unchanged assignments and rejects ambiguous history', async () => {
    const { replay, logs } = fixture();
    logs.mockResolvedValueOnce([]).mockResolvedValueOnce([{ meta: {} }]);
    await expect(replay('third')).resolves.toEqual({ id: 'action' });
    await expect(replay('third')).rejects.toMatchObject({ status: 409 });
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
    const source = { id: 'id', storeId, handoverTargetUserId: null };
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
