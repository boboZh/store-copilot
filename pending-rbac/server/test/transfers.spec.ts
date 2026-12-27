import { ConflictException } from '@nestjs/common';
import { requestContext } from '../src/common/context/request-context';
import { Kind } from '../src/modules/transfers/transfer-inputs';
import { TransfersService } from '../src/modules/transfers/transfers.service';

function fixture(kind: Kind, size = 2, operatorName = 'Admin') {
  const scope = { kind, source: 'old', storeId: 'store' };
  const status = kind === 'PENDING_INSPECTION' ? 'PENDING_CONFIRM' : 'TODO';
  const entries = Array.from({ length: size }, (_, i) => ({
    id: String(i),
    revision: String(i + 1),
    name: 'name-' + i,
    status,
  }));
  const rows = entries.map((entry) => ({
    ...entry,
    revision: BigInt(entry.revision),
    aiStatus: status,
    supervisorNameSnapshot: entry.name,
    reviewerNameSnapshot: entry.name,
    assigneeNameSnapshot: entry.name,
  }));
  const updateMany = jest.fn(async ({ where }: { where: { OR: unknown[] } }) => ({
    count: where.OR.length,
  }));
  const createMany = jest.fn();
  const db = {
    inTransaction: true,
    $transaction: jest.fn((work: () => Promise<unknown>) => work()),
    store: {
      updateMany: async () => ({ count: 1 }),
      findFirst: async () => ({ region: { path: '/region/' } }),
    },
    actionItem: { findMany: async () => rows, updateMany },
    inspectionSession: { findMany: async () => rows, updateMany },
    actionItemLog: { createMany },
    systemAuditLog: { createMany },
  };
  const cache = {
    getJson: async () => ({ scope, entries }),
    del: jest.fn().mockResolvedValue(1),
  };
  const admin = { operator: async () => ({ userId: 'admin', name: operatorName }) };
  const people = { candidates: async () => [{ userId: 'new', name: 'New' }] };
  const service = new TransfersService(
    ...([db, cache, admin, people] as unknown as ConstructorParameters<typeof TransfersService>),
  );
  const commit = () =>
    requestContext.runForTenant(
      'tenant',
      () => service.commit({ ...scope, target: 'new', version: 'x'.repeat(43) }),
      'admin',
    );
  return { commit, db, rows, cache, updateMany, createMany };
}

describe('TransfersService batch writes', () => {
  it('keeps id/revision pairs and individual logs across batches in one transaction', async () => {
    const { commit, db, updateMany, createMany } = fixture('ASSIGNEE', 201);
    await expect(commit()).resolves.toEqual({ transferred: 201 });
    expect(db.$transaction).toHaveBeenCalledTimes(1);
    expect(updateMany).toHaveBeenCalledTimes(2);
    expect(updateMany.mock.calls[1][0].where.OR).toEqual([{ id: '200', revision: 201n }]);
    expect(createMany).toHaveBeenCalledTimes(2);
    expect(createMany.mock.calls[0][0].data).toHaveLength(200);
    expect(createMany.mock.calls[1][0].data).toMatchObject([
      { actionItemId: '200', meta: { previousRevision: '201', from: { name: 'name-200' } } },
    ]);
  });

  it('keeps an audit record for each inspection', async () => {
    const { commit, createMany } = fixture('PENDING_INSPECTION');
    await commit();
    expect(createMany.mock.calls[0][0].data).toMatchObject([
      { resourceId: '0', metadata: { previousRevision: '1' } },
      { resourceId: '1', metadata: { previousRevision: '2' } },
    ]);
  });

  it.each([128, 129])(
    'preserves the full %i-code-point operator in inspection metadata and limits the display name',
    async (length) => {
      const displayName = '张'.repeat(127) + '𠮷';
      const name = length === 128 ? displayName : displayName + '明';
      const { commit, createMany } = fixture('PENDING_INSPECTION', 1, name);
      await expect(commit()).resolves.toEqual({ transferred: 1 });
      expect(createMany.mock.calls[0][0].data).toMatchObject([
        { operatorName: displayName, metadata: { operator: { userId: 'admin', name } } },
      ]);
    },
  );

  it('rejects a stale preview before moving any work', async () => {
    const { commit, rows, updateMany } = fixture('REVIEWER');
    rows[1].revision++;
    await expect(commit()).rejects.toThrow(ConflictException);
    expect(updateMany).not.toHaveBeenCalled();
  });

  it('aborts on partial matches without logging or consuming the preview', async () => {
    const { commit, cache, updateMany, createMany } = fixture('REVIEWER');
    updateMany.mockResolvedValueOnce({ count: 1 });
    await expect(commit()).rejects.toThrow(ConflictException);
    expect(createMany).not.toHaveBeenCalled();
    expect(cache.del).not.toHaveBeenCalled();
  });
});
