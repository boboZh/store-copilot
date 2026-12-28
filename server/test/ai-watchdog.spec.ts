import { Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { requestContext } from '@/common/context/request-context';
import { PrismaService } from '@/infra/prisma/prisma.service';
import { RedisService } from '@/infra/redis/redis.service';
import { AiBatchService, Batch } from '@/modules/ai/ai-batch';
import { AiQueue } from '@/modules/ai/ai-queue';
import { AiWatchdog } from '@/modules/ai/ai-watchdog';

const row: Batch = {
  id: 'memo',
  aiBatchStartedAt: new Date(0),
  aiExecutionStartedAt: new Date(100),
  aiAttemptCount: 1,
  aiRetryCount: 3,
};
function setup() {
  const tenants = jest
    .fn()
    .mockResolvedValueOnce([{ tenantId: '00000000-0000-4000-8000-000000000001' }])
    .mockResolvedValue([]);
  const expired = jest.fn().mockResolvedValue({ count: 0 });
  const memos = jest.fn().mockResolvedValue([row]);
  const inspections = jest.fn().mockResolvedValue([]);
  const db = {
    aiWatchdogTenants: tenants,
    voiceMemo: { findMany: memos, updateMany: expired },
    inspectionSession: { findMany: inspections, updateMany: expired },
  } as unknown as PrismaService;
  const acquireLock = jest.fn().mockResolvedValue(true);
  const releaseLock = jest.fn().mockResolvedValue(true);
  const redis = { acquireLock, releaseLock } as unknown as RedisService;
  const state = jest.fn().mockResolvedValue('unknown');
  const recover = jest.fn().mockResolvedValue(undefined);
  const fail = jest.fn().mockResolvedValue({ count: 1 });
  const watchdog = new AiWatchdog(
    db,
    redis,
    { state, recover } as unknown as AiQueue,
    { fail, canRecover: jest.fn().mockResolvedValue(true) } as unknown as AiBatchService,
  );
  return {
    watchdog,
    expired,
    tenants,
    memos,
    inspections,
    acquireLock,
    releaseLock,
    state,
    recover,
    fail,
  };
}
beforeEach(() => {
  jest.useFakeTimers({ now: 90000 });
  jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
});
afterEach(() => {
  jest.restoreAllMocks();
  jest.useRealTimers();
});

it.each(['active', 'waiting', 'delayed', 'prioritized', 'waiting-children'])(
  'leaves a %s job alone even on its final round',
  async (state) => {
    const s = setup();
    s.memos.mockResolvedValue([{ ...row, aiAttemptCount: 2 }]);
    s.state.mockResolvedValue(state);
    await s.watchdog.sweep();
    expect(s.memos.mock.calls[0][0].where).toEqual({
      updatedAt: { lt: new Date(30000) },
      aiStatus: 'PENDING',
    });
    expect(s.recover).not.toHaveBeenCalled();
    expect(s.fail).not.toHaveBeenCalled();
  },
);
it.each(['completed', 'failed', 'unknown'])(
  'recovers a %s job only with budget, retaining its tenant and retry count',
  async (state) => {
    const s = setup();
    s.state.mockResolvedValue(state);
    s.inspections.mockResolvedValue([{ ...row, aiAttemptCount: 2 }]);
    await s.watchdog.sweep();
    expect(s.recover).toHaveBeenCalledTimes(1);
    expect(s.recover).toHaveBeenCalledWith(
      {
        tenantId: '00000000-0000-4000-8000-000000000001',
        stream: 'A',
        sourceId: 'memo',
        retryCount: 3,
      },
      state,
    );
    expect(s.fail).toHaveBeenCalledWith(
      {
        tenantId: '00000000-0000-4000-8000-000000000001',
        stream: 'B',
        sourceId: 'memo',
        retryCount: 3,
      },
      expect.objectContaining({ aiAttemptCount: 2 }),
    );
  },
);
it('does not mistake a Redis error for a missing task, and releases its lease', async () => {
  const s = setup();
  s.state.mockRejectedValue(new Error());
  await s.watchdog.sweep();
  expect(s.recover).not.toHaveBeenCalled();
  expect(s.fail).not.toHaveBeenCalled();
  const [key, token] = s.acquireLock.mock.calls[0];
  expect(s.releaseLock).toHaveBeenCalledWith(key, token);
});
it('checks both hard limits independently of recent edits and Redis availability', async () => {
  const s = setup();
  s.acquireLock.mockRejectedValue(new Error());
  await s.watchdog.sweep();
  expect(s.expired.mock.calls.map((c) => c[0].where.aiStatus)).toEqual(['PENDING', 'PROCESSING']);
  expect(s.expired.mock.calls[0][0].where.OR).toEqual([
    { aiBatchStartedAt: { lte: new Date(-90000) } },
    { aiExecutionStartedAt: { lte: new Date(-30000) } },
  ]);
  expect(s.expired.mock.calls[1][0].data.aiStatus).toBe('FAILED');
  expect(s.memos).not.toHaveBeenCalled();
});
it('does not compete with another sweep for the same tenant', async () => {
  const s = setup();
  s.acquireLock.mockResolvedValue(false);
  await s.watchdog.sweep();
  expect(s.memos).not.toHaveBeenCalled();
  expect(s.releaseLock).not.toHaveBeenCalled();
});
it('paginates stale records, restores tenant context and rejects tenant enumeration inside requests', async () => {
  const s = setup();
  s.tenants.mockResolvedValueOnce([{ tenantId: '00000000-0000-4000-8000-000000000002' }]);
  s.memos.mockResolvedValueOnce(
    Array.from({ length: 100 }, (_, id) => ({ ...row, id: String(id) })),
  );
  s.state.mockImplementation((job) => {
    expect(requestContext.requireTenant()).toBe(job.tenantId);
    return 'unknown';
  });
  await s.watchdog.sweep();
  expect(s.memos.mock.calls[1][0].where.id).toEqual({ gt: '99' });
  expect(s.recover).toHaveBeenCalledTimes(102);
  expect(s.recover.mock.calls.at(-1)?.[0].tenantId).toBe('00000000-0000-4000-8000-000000000002');
  expect(requestContext.get()).toBeUndefined();
  const db = new PrismaService(new ConfigService(), {} as RedisService);
  await expect(
    requestContext.runForTenant('00000000-0000-4000-8000-000000000001', () =>
      db.aiWatchdogTenants(),
    ),
  ).rejects.toThrow(/后台/);
  await db.onModuleDestroy();
});
it('sweeps on start and once a minute without overlapping, then stops', async () => {
  const s = setup();
  let complete!: () => void;
  const sweep = jest.spyOn(s.watchdog, 'sweep').mockImplementationOnce(
    () =>
      new Promise<void>((resolve) => {
        complete = resolve;
      }),
  );
  s.watchdog.start();
  s.watchdog.start();
  await jest.advanceTimersByTimeAsync(60000);
  expect(sweep).toHaveBeenCalledTimes(1);
  complete();
  await jest.advanceTimersByTimeAsync(60000);
  expect(sweep).toHaveBeenCalledTimes(2);
  await s.watchdog.stop();
  await jest.advanceTimersByTimeAsync(60000);
  expect(sweep).toHaveBeenCalledTimes(2);
});

it('keeps other tenants recoverable during a slow backlog with bounded queue checks', async () => {
  const s = setup();
  s.tenants
    .mockReset()
    .mockResolvedValueOnce([
      { tenantId: '00000000-0000-4000-8000-000000000001' },
      { tenantId: '00000000-0000-4000-8000-000000000002' },
    ])
    .mockResolvedValue([]);
  const backlog = Array.from({ length: 40 }, (_, i) => ({
    ...row,
    id: String(i).padStart(2, '0'),
  }));
  s.memos.mockImplementation(async ({ where }) =>
    requestContext.requireTenant() === '00000000-0000-4000-8000-000000000001'
      ? backlog.filter((entry) => !where.id || entry.id > where.id.gt)
      : [row],
  );
  let active = 0;
  let peak = 0;
  s.state.mockImplementation(async (job) => {
    if (job.tenantId === '00000000-0000-4000-8000-000000000002') return 'unknown';
    peak = Math.max(peak, ++active);
    await new Promise((resolve) => setTimeout(resolve, 2000));
    active--;
    return 'active';
  });
  const sweep = s.watchdog.sweep();
  await jest.advanceTimersByTimeAsync(85000);
  await sweep;
  expect(s.recover).toHaveBeenCalledWith(
    expect.objectContaining({ tenantId: '00000000-0000-4000-8000-000000000002' }),
    'unknown',
  );
  expect(peak).toBeGreaterThan(1);
  expect(peak).toBeLessThanOrEqual(8);
  expect(s.state).toHaveBeenCalledTimes(41);
  expect(s.fail).not.toHaveBeenCalled();
});

it('limits repeated timeouts during a queue outage without failing or replaying unseen jobs', async () => {
  const s = setup();
  s.memos.mockResolvedValueOnce(Array.from({ length: 100 }, (_, i) => ({ ...row, id: String(i) })));
  s.state.mockRejectedValue(new Error('command timeout'));
  await s.watchdog.sweep();
  expect(s.state.mock.calls.length).toBeGreaterThan(0);
  expect(s.state.mock.calls.length).toBeLessThanOrEqual(8);
  expect(s.recover).not.toHaveBeenCalled();
  expect(s.fail).not.toHaveBeenCalled();
  expect(s.releaseLock).toHaveBeenCalledTimes(1);
});

it('checks later tenant groups before a dual-track backlog can exhaust their deadline', async () => {
  const s = setup();
  jest.setSystemTime(119000);
  const page = [
    '00000000-0000-4000-8000-000000000001',
    '00000000-0000-4000-8000-000000000002',
    '00000000-0000-4000-8000-000000000003',
    '00000000-0000-4000-8000-000000000004',
    '00000000-0000-4000-8000-000000000005',
  ].map((tenantId) => ({ tenantId }));
  s.tenants.mockReset().mockResolvedValueOnce(page).mockResolvedValue([]);
  const queued = { ...row, aiExecutionStartedAt: null, aiAttemptCount: 0 };
  const arrivals: number[] = [];
  function records({ where }: { where: { id?: { gt: string } } }) {
    const tenant = requestContext.requireTenant();
    if (tenant === '00000000-0000-4000-8000-000000000005') return [queued];
    if (tenant !== '00000000-0000-4000-8000-000000000001') return [];
    return Array.from({ length: 100 }, (_, i) => ({
      ...queued,
      id: String(i).padStart(3, '0'),
    })).filter((entry) => !where.id || entry.id > where.id.gt);
  }
  s.memos.mockImplementation(records);
  s.inspections.mockImplementation(records);
  s.state.mockImplementation(async (job) => {
    if (job.tenantId === '00000000-0000-4000-8000-000000000005') {
      arrivals.push(Date.now());
      return 'unknown';
    }
    await new Promise((resolve) => setTimeout(resolve, 2500));
    return 'active';
  });
  const sweep = s.watchdog.sweep();
  await jest.advanceTimersByTimeAsync(70000);
  await sweep;
  expect(arrivals).toHaveLength(2);
  expect(s.expired).toHaveBeenCalledTimes(10);
  expect(s.state.mock.calls.length).toBeLessThan(202);
  expect(Math.max(...arrivals)).toBeLessThan(180000);
  expect(s.recover).toHaveBeenCalledTimes(2);
  expect(s.fail).not.toHaveBeenCalled();
});

it('checks expiry for every tenant and rotates to an unserved group after a busy minute', async () => {
  const s = setup();
  const page = Array.from({ length: 9 }, (_, i) => ({ tenantId: tenant(i) }));
  s.tenants.mockReset().mockImplementation(async (after) => (after ? [] : page));
  const checked: string[] = [];
  s.state.mockImplementation(async (job) => {
    checked.push(job.tenantId);
    if (job.tenantId === tenant(3)) jest.setSystemTime(Date.now() + 49000);
    return 'waiting';
  });
  await s.watchdog.sweep();
  expect(s.expired).toHaveBeenCalledTimes(18);
  expect(checked).toHaveLength(4);
  checked.length = 0;
  await s.watchdog.sweep();
  expect(s.expired).toHaveBeenCalledTimes(36);
  expect(checked[0]).toBe(tenant(4));
  expect(checked).toContain(tenant(8));
});

it.each([
  { tenants: 1, count: 81 },
  { tenants: 9, count: 33 },
])(
  'continues both tracks across minutes then wraps for $tenants tenant(s)',
  async ({ tenants, count }) => {
    const s = setup();
    const page = Array.from({ length: tenants }, (_, i) => ({ tenantId: tenant(i) }));
    s.tenants.mockReset().mockImplementation(async (after) => (after ? [] : page));
    const queued = { ...row, aiExecutionStartedAt: null, aiAttemptCount: 0 };
    const rows = Array.from({ length: count }, (_, i) => ({
      ...queued,
      id: String(i + 1).padStart(3, '0'),
    }));
    const tail = rows[count - 1].id;
    function records({ where }: { where: { id?: { gt?: string; lte?: string } } }) {
      if (Number(requestContext.requireTenant().slice(-1)) % 4 !== 0) return [];
      const { gt, lte } = where.id ?? {};
      return rows.filter(({ id }) => (!gt || id > gt) && (!lte || id <= lte));
    }
    s.memos.mockImplementation(records);
    s.inspections.mockImplementation(records);
    let second = false;
    const visited = new Set<string>();
    s.state.mockImplementation(async (job) => {
      if (!second) await new Promise((resolve) => setTimeout(resolve, 2500));
      if (second) visited.add([job.tenantId, job.stream, job.sourceId].join(':'));
      return job.tenantId === tenant(0) && (job.sourceId === tail || job.sourceId === '000')
        ? 'unknown'
        : 'waiting';
    });
    jest.setSystemTime(61000);
    const sweep = s.watchdog.sweep();
    await jest.advanceTimersByTimeAsync(60000);
    await sweep;
    expect(s.recover).not.toHaveBeenCalled();
    rows.unshift({ ...queued, id: '000' });
    second = true;
    const previous = s.state.mock.calls.length;
    await s.watchdog.sweep();
    const calls = s.state.mock.calls.slice(previous);
    for (const stream of ['A', 'B']) {
      const ids = calls
        .map(([job]) => job)
        .filter((job) => job.stream === stream && job.tenantId === tenant(0))
        .map((job) => job.sourceId);
      expect(ids.indexOf(tail)).toBeGreaterThanOrEqual(0);
      expect(ids.indexOf(tail)).toBeLessThan(ids.indexOf('000'));
      expect(ids).toHaveLength(count + 1);
    }
    expect(visited.size).toBe(calls.length);
    expect(s.recover).toHaveBeenCalledTimes(4);
    expect(s.fail).not.toHaveBeenCalled();
  },
);

function tenant(i: number) {
  return '00000000-0000-4000-8000-00000000000' + i;
}
