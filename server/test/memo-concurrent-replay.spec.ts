import { ForbiddenException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { requestContext } from '@/common/context/request-context';
import { MemoActions } from '@/modules/memos/memo-actions';
import { write } from '@/modules/organization/write-transaction';

function prismaError(code: string) {
  return new Prisma.PrismaClientKnownRequestError('write failed', { code, clientVersion: 'test' });
}

function fixture() {
  const deadline = new Date('2026-12-28T15:59:00Z');
  const evidence = ['tenant/ACTION/20261224/8ae8afec-ee86-42af-a846-77c153ca297b'];
  const card = {
    actionItemId: null as string | null,
    category: { code: 'EQUIPMENT' },
    memo: { storeId: 'store', imageUrls: [] },
    summary: '维修',
  };
  const action = {
    id: 'winner',
    creatorUserId: 'creator',
    assigneeUserId: 'manager',
    title: card.summary,
    description: card.summary,
    originalDeadlineAt: deadline,
    evidenceImageUrls: evidence,
  };
  const db = {
    inTransaction: false,
    $transaction: jest.fn(async (work: () => Promise<unknown>, _options: unknown) => {
      db.inTransaction = true;
      try {
        return await work();
      } finally {
        db.inTransaction = false;
      }
    }),
    memoCard: {
      findFirstOrThrow: jest.fn(async () => ({ ...card })),
      findFirst: jest.fn(async () => ({ ...card })),
    },
    store: {
      updateMany: jest.fn(async () => {
        // A competing transaction commits the link while we wait for its store lock.
        card.actionItemId = action.id;
        throw prismaError('P2034');
      }),
    },
    actionItem: { findFirstOrThrow: jest.fn(async () => action), create: jest.fn() },
    actionItemLog: { findMany: jest.fn().mockResolvedValue([]) },
  };
  const access = { memoCardWhere: jest.fn().mockResolvedValue({}) };
  const files = { verifyUploads: jest.fn() };
  const reader = { detail: jest.fn().mockResolvedValue({ id: action.id }) };
  const service = new MemoActions(
    ...([db, access, files, reader] as unknown as ConstructorParameters<typeof MemoActions>),
  );
  const submit = () =>
    requestContext.runForTenant(
      'tenant',
      () =>
        service.create('card', {
          assignee_user_id: 'manager',
          deadline_at: deadline,
          evidence_image_urls: evidence,
        }),
      'creator',
    );
  return { db, action, access, files, reader, submit };
}

describe('concurrent memo conversion', () => {
  it('reads the winning link without another store write or upload check', async () => {
    const { db, files, access, reader, submit } = fixture();
    await expect(submit()).resolves.toEqual({ id: 'winner' });
    expect(db.$transaction).toHaveBeenCalledTimes(2);
    for (const [, options] of db.$transaction.mock.calls) {
      expect(options).toMatchObject({ isolationLevel: 'Serializable' });
    }
    expect(db.store.updateMany).toHaveBeenCalledTimes(1);
    expect(files.verifyUploads).toHaveBeenCalledTimes(1);
    expect(access.memoCardWhere.mock.calls).toEqual([['store'], ['store']]);
    expect(db.actionItem.create).not.toHaveBeenCalled();
    expect(reader.detail).toHaveBeenCalledWith('winner');
  });

  it('rechecks current store access before reading the winning action', async () => {
    const { access, db, reader, submit } = fixture();
    access.memoCardWhere.mockResolvedValueOnce({}).mockRejectedValueOnce(new ForbiddenException());
    await expect(submit()).rejects.toMatchObject({ status: 403 });
    expect(db.$transaction).toHaveBeenCalledTimes(2);
    expect(db.actionItem.findFirstOrThrow).not.toHaveBeenCalled();
    expect(reader.detail).not.toHaveBeenCalled();
  });

  it('denies a nonparticipant even when the card is visible', async () => {
    const { action, db, reader, submit } = fixture();
    action.creatorUserId = 'someone-else';
    await expect(submit()).rejects.toMatchObject({ status: 403 });
    expect(db.actionItemLog.findMany).not.toHaveBeenCalled();
    expect(reader.detail).not.toHaveBeenCalled();
  });

  it('rejects a different confirmation after the retry', async () => {
    const { action, reader, submit } = fixture();
    action.title = '不同标题';
    await expect(submit()).rejects.toMatchObject({
      status: 409,
      message: '已创建的待办与本次确认内容不一致',
    });
    expect(reader.detail).not.toHaveBeenCalled();
  });

  it('stops after the second serialization failure', async () => {
    const { db, submit } = fixture();
    db.actionItem.findFirstOrThrow.mockRejectedValueOnce(prismaError('P2034'));
    await expect(submit()).rejects.toMatchObject({
      status: 409,
      message: '数据已变化，请刷新后重试',
    });
    expect(db.$transaction).toHaveBeenCalledTimes(2);
  });

  it('keeps retries disabled by default and preserves relation conflicts', async () => {
    const work = jest.fn();
    const db = { $transaction: jest.fn().mockRejectedValueOnce(prismaError('P2034')) };
    const client = db as unknown as Parameters<typeof write>[0];
    await expect(write(client, work)).rejects.toMatchObject({ status: 409 });
    expect(db.$transaction).toHaveBeenCalledTimes(1);
    db.$transaction.mockRejectedValueOnce(prismaError('P2003'));
    await expect(write(client, work, { retryP2034Once: true })).rejects.toMatchObject({
      status: 409,
      message: '数据仍被引用或关联已变更',
    });
    expect(db.$transaction).toHaveBeenCalledTimes(2);
  });
});
