import { requestContext } from '@/common/context/request-context';
import { PrismaService } from '@/infra/prisma/prisma.service';

const tenant = '00000000-0000-4000-8000-000000000001',
  owner = '00000000-0000-4000-8000-000000000002';
const mockQuery = jest.fn();
const mockExecute = jest.fn();
jest.mock('@prisma/client', () => ({
  ...jest.requireActual('@prisma/client'),
  PrismaClient: class {
    $extends() {
      return this;
    }
    $transaction(work: (tx: unknown) => Promise<unknown>) {
      return work({ $queryRaw: mockQuery, $executeRaw: mockExecute });
    }
  },
}));

function claim() {
  const db = new PrismaService(
    ...([{ get: jest.fn() }, {}] as unknown as ConstructorParameters<typeof PrismaService>),
  );
  return requestContext.runForTenant(
    tenant,
    () => db.$transaction(() => db.claimInspection('session', 123n)),
    { membershipId: owner, accountId: owner },
  );
}

beforeEach(() => {
  jest.resetAllMocks();
});

it('claims the session first, locks without waiting and advances the store row version', async () => {
  mockQuery.mockResolvedValueOnce([{ store_id: 'store' }]).mockResolvedValueOnce([{ id: 'store' }]);
  mockExecute.mockResolvedValueOnce(1);
  await expect(claim()).resolves.toBe(true);
  const [session, store] = mockQuery.mock.calls;
  expect(session[0].join('?')).toContain('UPDATE inspection_sessions');
  expect(session.slice(1)).toEqual([tenant, 'session', owner, 123n]);
  expect(store[0].join('?')).toContain('FOR NO KEY UPDATE NOWAIT');
  expect(store.slice(1)).toEqual([tenant, 'store']);
  expect(mockExecute.mock.invocationCallOrder[0]).toBeGreaterThan(
    mockQuery.mock.invocationCallOrder[1],
  );
  expect(mockExecute.mock.calls[0][0].join('?')).toContain('UPDATE stores SET status = status');
  expect(mockExecute.mock.calls[0].slice(1)).toEqual([tenant, 'store']);
});

it('does not touch the store when another confirmation already won', async () => {
  mockQuery.mockResolvedValueOnce([]);
  await expect(claim()).resolves.toBe(false);
  expect(mockQuery).toHaveBeenCalledTimes(1);
  expect(mockExecute).not.toHaveBeenCalled();
});

it('does not try a blocking update after a lock conflict', async () => {
  const conflict = new Error('lock not available');
  mockQuery.mockResolvedValueOnce([{ store_id: 'store' }]).mockRejectedValueOnce(conflict);
  await expect(claim()).rejects.toBe(conflict);
  expect(mockExecute).not.toHaveBeenCalled();
});

it('serializes tag configuration writers while allowing concurrent category foreign keys', async () => {
  const db = new PrismaService(
    ...([{ get: jest.fn() }, {}] as unknown as ConstructorParameters<typeof PrismaService>),
  );
  mockQuery.mockResolvedValueOnce([{ tag_limit: 10 }]).mockResolvedValueOnce([]);
  await expect(
    requestContext.runForTenant(tenant, () => db.$transaction(() => db.lockTagConfiguration())),
  ).resolves.toBe(10);
  const [rule, categories] = mockQuery.mock.calls;
  expect(rule[0].join('?')).toContain('FOR UPDATE');
  expect(categories[0].join('?')).toContain('ORDER BY id FOR NO KEY UPDATE');
  expect(categories[1]).toBe(tenant);
});
