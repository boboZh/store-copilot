import { randomUUID } from 'node:crypto';
import { requestContext } from '../src/common/context/request-context';
import { Kind } from '../src/modules/transfers/transfer-inputs';
import { moveWork } from '../src/modules/transfers/transfers.service';
import { assertBatch } from '../src/modules/transfers/transfer-batch';
import type { Subject } from '../src/modules/permissions/store-access.service';
import type { Models } from '../src/infra/prisma/prisma.service';

function fixture(kind: Kind, size = 2, name = '管理员') {
  const scope = { kind, sourceMembershipId: randomUUID(), storeId: randomUUID() };
  const entries = Array.from({ length: size }, (_, i) => ({
    id: String(i),
    revision: String(i + 1),
    accountId: 'old',
    name: 'name-' + i,
    status: kind === 'PENDING_INSPECTION' ? 'PENDING_CONFIRM' : 'TODO',
  }));
  const updateMany = jest.fn(async ({ where }: { where: { OR: unknown[] } }) => ({
    count: where.OR.length,
  }));
  const createMany = jest.fn();
  const tx = {
    actionItem: { updateMany },
    inspectionSession: { updateMany },
    actionItemLog: { createMany },
    systemAuditLog: { createMany },
  } as unknown as Models;
  const actor = { membershipId: randomUUID(), accountId: randomUUID(), name };
  const target = { membershipId: randomUUID(), accountId: randomUUID(), name: '接任人' };
  const commit = () =>
    requestContext.run({ requestId: 'test' }, () => {
      requestContext.setVerifiedSubject({
        ...actor,
        tenantId: randomUUID(),
        roleId: randomUUID(),
        contextVersion: 1n,
      } as unknown as Subject);
      return moveWork(tx, scope, entries, target, actor);
    });
  return { commit, entries, updateMany, createMany, actor };
}
it('keeps id/revision pairs and individual logs across batches in one transaction', async () => {
  const { commit, updateMany, createMany } = fixture('ASSIGNEE', 201);
  await commit();
  expect(updateMany).toHaveBeenCalledTimes(2);
  expect(updateMany.mock.calls[1][0].where.OR).toEqual([{ id: '200', revision: 201n }]);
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
  'preserves the full %i-code-point operator in both unbounded audit fields',
  async (length) => {
    const name = '张'.repeat(length - 1) + '𠮷';
    const { commit, createMany, actor } = fixture('PENDING_INSPECTION', 1, name);
    await commit();
    expect(createMany.mock.calls[0][0].data).toMatchObject([
      { operatorNameSnapshot: name, metadata: { operator: actor } },
    ]);
  },
);
it('rejects a stale preview before moving any work', () => {
  const { entries } = fixture('REVIEWER');
  const work = { entries, stores: [], operations: [] };
  expect(() =>
    assertBatch(work, { ...work, entries: [entries[0], { ...entries[1], revision: '3' }] }),
  ).toThrow('重新预览');
});
it('aborts on partial matches without logging or consuming the preview', async () => {
  const { commit, updateMany, createMany } = fixture('REVIEWER');
  updateMany.mockResolvedValueOnce({ count: 1 });
  await expect(commit()).rejects.toThrow('重新预览');
  expect(createMany).not.toHaveBeenCalled();
});
