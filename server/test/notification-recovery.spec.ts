import { DispatchPublisher } from '@/modules/notifications/notification-queue';
import { EventEmitter } from 'node:events';
import { Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Queue, Worker } from 'bullmq';
import Redis, { type RedisOptions } from 'ioredis';
import { requestContext } from '@/common/context/request-context';
import type { PrismaService } from '@/infra/prisma/prisma.service';
import { redisTimeoutMs } from '@/infra/redis/initial-connection';
import * as consent from '@/modules/notifications/consent';
import { notificationWorker } from '@/modules/notifications/notification-worker';
import type { VerifiedPeople } from '@/modules/permissions/verified-people';

jest.mock('bullmq', () => ({
  Queue: jest.fn(),
  Worker: jest.fn(),
  DelayedError: class extends Error {},
  WaitingError: class extends Error {},
}));
jest.mock('ioredis', () =>
  jest.fn((options) => ({
    options,
    status: 'ready',
    on: jest.fn(),
    disconnect: jest.fn(),
    eval: jest.fn().mockResolvedValue(0),
  })),
);

const tenantId = '00000000-0000-4000-8000-000000000001';
const id = '00000000-0000-4000-8000-000000000002';
const now = new Date('2026-12-28T04:00:00Z');
const queueCtor = Queue as unknown as jest.Mock;
const workerCtor = Worker as unknown as jest.Mock;
const redisCtor = Redis as unknown as jest.Mock;

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function pair() {
  const client = () => ({
    on: jest.fn(),
    waitUntilReady: jest.fn().mockResolvedValue(undefined),
    close: jest.fn().mockResolvedValue(undefined),
  });
  const queue = { ...client(), addBulk: jest.fn().mockResolvedValue([]) };
  const worker = { ...client(), run: jest.fn().mockResolvedValue(undefined) };
  queueCtor.mockReturnValueOnce(queue);
  workerCtor.mockReturnValueOnce(worker);
  return { queue, worker };
}

function start(extra = {}, settings = {}, clock = () => now) {
  const inbox = jest.fn().mockResolvedValue([]);
  const db = {
    aiWatchdogTenants: jest.fn().mockResolvedValue([{ tenantId }]),
    notificationLog: { findMany: inbox },
    ...extra,
  } as unknown as PrismaService;
  const config = new ConfigService({ WECHAT_SEND_ENABLED: false, ...settings });
  const service = notificationWorker(config, db, {} as VerifiedPeople, undefined, clock);
  return { service, inbox };
}

function startWithPendingReceipt(concurrency = 2) {
  const other = '00000000-0000-4000-8000-000000000003';
  const row = { id, status: 'PENDING', expiresAt: new Date(+now - 1), sequence: 1 };
  const expired = jest.fn();
  const deleteMany = jest.fn().mockResolvedValue({ count: 1 });
  const receipts = {
    findMany: jest.fn(async ({ where }: { where: { status?: string } }) => {
      const tenant = requestContext.requireTenant();
      if (where.status === 'PENDING') return tenant === tenantId ? [{ id }] : [];
      expired(tenant);
      return tenant === other && !deleteMany.mock.calls.length ? [row] : [];
    }),
    findFirst: jest.fn().mockResolvedValue(row),
    updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    deleteMany,
  };
  const tx = {
    wechatSubscriptionReceipt: receipts,
    wechatSubscriptionPreference: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
  };
  const template = {
    client_id: 'client',
    app_id: 'app',
    environment: 'trial',
    scene: 'VERIFY_PENDING',
    template_id: 'template',
    version: '1',
    fields: [{ key: 'thing1', source: 'summary' }],
    approved: true,
  };
  const { service } = start(
    {
      ...tx,
      aiWatchdogTenants: jest.fn().mockResolvedValue([{ tenantId }, { tenantId: other }]),
      lockProfiles: jest.fn(),
      $transaction: (work: (client: typeof tx) => Promise<void>) => work(tx),
    },
    {
      NOTIFICATION_WORKER_CONCURRENCY: concurrency,
      WECHAT_SEND_ENABLED: true,
      WECHAT_SEND_ENABLED_AT: '2020-01-01T00:00:00Z',
      WECHAT_APP_ID: template.app_id,
      IAM_MINI_CLIENT_ID: template.client_id,
      WECHAT_ENV: template.environment,
      WECHAT_SUBSCRIPTION_TEMPLATES: JSON.stringify([template]),
    },
  );
  return { service, expired, receipts, other };
}

beforeEach(() => {
  jest.useFakeTimers();
  jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
});

afterEach(() => {
  jest.restoreAllMocks();
  redisCtor.mockClear();
  queueCtor.mockReset();
  workerCtor.mockReset();
  jest.useRealTimers();
});

it('retires silent C04 and AppID sockets without destroying their replacements early', async () => {
  pair();
  const { Redis: Client } = jest.requireActual<typeof import('ioredis')>('ioredis');
  const locks: Redis[] = [];
  function createClient(options: RedisOptions) {
    const client = new Client({ ...options, lazyConnect: true });
    if (options.keyPrefix) locks.push(client);
    return client;
  }
  function attachSocket(client: Redis) {
    const stream = Object.assign(new EventEmitter(), {
      writable: true,
      write: jest.fn(),
      destroy: jest.fn(),
    });
    Object.assign(client, { stream, status: 'ready', condition: { select: 0 } });
    return stream;
  }
  await redisCtor.withImplementation(createClient, async () => {
    const { service } = start();
    try {
      expect(locks).toHaveLength(2);
      expect(queueCtor.mock.calls[0][1].connection.options.socketTimeout).toBeUndefined();
      for (const client of locks) {
        expect(client.options).toMatchObject({
          commandTimeout: redisTimeoutMs,
          socketTimeout: redisTimeoutMs,
          enableOfflineQueue: false,
          autoResendUnfulfilledCommands: false,
          maxRetriesPerRequest: 0,
        });
        const first = attachSocket(client);
        const oldWrite = expect(client.set('first', '1')).rejects.toThrow('Command timed out');
        expect(first.write).toHaveBeenCalledTimes(1);
        client.emit('close');
        await jest.advanceTimersByTimeAsync(100);
        const next = attachSocket(client);
        const newWrite = expect(client.set('next', '1')).rejects.toThrow('Command timed out');
        await jest.advanceTimersByTimeAsync(redisTimeoutMs - 100);
        expect(next.destroy).not.toHaveBeenCalled();
        await jest.advanceTimersByTimeAsync(100);
        expect(next.destroy).toHaveBeenCalledTimes(1);
        await Promise.all([oldWrite, newWrite]);
      }
    } finally {
      await service.close();
    }
  });
});

it('waits for the cold Redis handshake before the first morning lock attempt', async () => {
  pair();
  const ready = deferred<void>();
  const connect = jest.fn(() => ready.promise);
  const set = jest.fn().mockResolvedValue(null);
  await redisCtor.withImplementation(
    (options: RedisOptions) => ({
      status: options.lazyConnect ? 'wait' : 'ready',
      on: jest.fn(),
      disconnect: jest.fn(),
      connect,
      set,
    }),
    async () => {
      const { service } = start({}, {}, () => new Date('2026-12-28T01:00:00Z'));
      try {
        await jest.advanceTimersByTimeAsync(100);
        expect(connect).toHaveBeenCalledTimes(1);
        expect(set).not.toHaveBeenCalled();
        ready.resolve();
        await jest.advanceTimersByTimeAsync(0);
        expect(set).toHaveBeenCalledWith(
          'lock:daily_remind:20261228',
          expect.any(String),
          'EX',
          1800,
          'NX',
        );
      } finally {
        ready.resolve();
        await service.close();
      }
    },
  );
});

it('cleans all tenants during a stalled publish and requeues by ID on reconnect', async () => {
  const { queue, worker } = pair();
  const blocked = deferred<void>();
  queue.addBulk.mockReturnValueOnce(blocked.promise);
  const { service, expired, receipts, other } = startWithPendingReceipt();
  try {
    await jest.advanceTimersByTimeAsync(0);
    expect(queue.addBulk).toHaveBeenCalledTimes(1);
    expect(expired.mock.calls).toEqual([[tenantId], [other]]);
    expect(receipts.updateMany).toHaveBeenCalledWith({
      where: { id, sequence: 1, status: 'PENDING' },
      data: { status: 'UNKNOWN', sessionRef: null, nextCheckAt: null },
    });
    expect(receipts.deleteMany).toHaveBeenCalledTimes(1);
    const publisher = queueCtor.mock.calls[0][1].connection;
    expect(publisher.options).toMatchObject({
      enableOfflineQueue: false,
      commandTimeout: redisTimeoutMs,
      maxRetriesPerRequest: 0,
      autoResendUnfulfilledCommands: false,
    });
    expect(workerCtor.mock.calls[0][2].connection).toEqual({
      host: '127.0.0.1',
      port: 6379,
      db: 0,
      password: undefined,
      connectTimeout: redisTimeoutMs,
    });
    await jest.advanceTimersByTimeAsync(redisTimeoutMs);
    expect(publisher.disconnect).toHaveBeenCalledWith(true);
    publisher.status = 'reconnecting';
    await jest.advanceTimersByTimeAsync(5000 - redisTimeoutMs);
    expect(expired.mock.calls).toEqual([[tenantId], [other], [tenantId], [other]]);
    expect(queue.addBulk).toHaveBeenCalledTimes(1);
    publisher.status = 'ready';
    await jest.advanceTimersByTimeAsync(5000);
    expect(queue.addBulk).toHaveBeenCalledTimes(2);
    expect(queue.addBulk).toHaveBeenLastCalledWith([
      {
        name: 'consent',
        data: { tenantId, id },
        opts: {
          jobId: tenantId + '-' + id,
          priority: 0,
          removeOnComplete: true,
          removeOnFail: true,
        },
      },
    ]);
    expect(worker.run).toHaveBeenCalledTimes(1);
  } finally {
    blocked.resolve();
    await service.close();
  }
});

it('bounds shutdown during a stuck pipeline without reconnecting the publisher', async () => {
  const { queue, worker } = pair();
  const blocked = deferred<void>();
  queue.addBulk.mockReturnValueOnce(blocked.promise);
  const { service } = startWithPendingReceipt();
  await jest.advanceTimersByTimeAsync(0);
  expect(queue.addBulk).toHaveBeenCalledTimes(1);
  const closed = jest.fn();
  const shutdown = service.close().then(closed);
  await jest.advanceTimersByTimeAsync(redisTimeoutMs);
  expect(closed).toHaveBeenCalledTimes(1);
  const publisher = queueCtor.mock.calls[0][1].connection;
  expect(publisher.disconnect).toHaveBeenCalledTimes(1);
  expect(publisher.disconnect).not.toHaveBeenCalledWith(true);
  expect(queue.close).toHaveBeenCalledTimes(1);
  expect(worker.close).toHaveBeenCalledTimes(1);
  blocked.resolve();
  await shutdown;
  await jest.advanceTimersByTimeAsync(10000);
  expect(queue.addBulk).toHaveBeenCalledTimes(1);
});

it.each(['queue', 'worker'] as const)(
  'replaces both clients after a rejected %s handshake and resumes deduplicated consent jobs',
  async (failed) => {
    const first = pair();
    first[failed].waitUntilReady.mockRejectedValue(new Error('INFO unavailable'));
    const next = pair();
    const sweep = jest.spyOn(consent, 'expireReceipts').mockResolvedValue(undefined);
    jest.spyOn(consent, 'dueReceipts').mockResolvedValue([{ id }]);
    const { service } = start();
    try {
      await jest.advanceTimersByTimeAsync(0);
      expect(first.queue.close).toHaveBeenCalledTimes(1);
      expect(sweep).toHaveBeenCalledTimes(1);
      expect(first.worker.close).toHaveBeenCalledTimes(1);
      expect(first.queue.addBulk).not.toHaveBeenCalled();
      expect(first.worker.run).not.toHaveBeenCalled();
      expect(queueCtor).toHaveBeenCalledTimes(1);
      await jest.advanceTimersByTimeAsync(5000);
      expect(next.worker.run).toHaveBeenCalledTimes(1);
      expect(next.queue.addBulk).toHaveBeenCalledTimes(1);
      expect(next.queue.addBulk).toHaveBeenCalledWith([
        {
          name: 'consent',
          data: { tenantId, id },
          opts: {
            jobId: tenantId + '-' + id,
            priority: 0,
            removeOnComplete: true,
            removeOnFail: true,
          },
        },
      ]);
      await jest.advanceTimersByTimeAsync(5000);
      expect(queueCtor).toHaveBeenCalledTimes(2);
      expect(workerCtor).toHaveBeenCalledTimes(2);
      expect(next.worker.run).toHaveBeenCalledTimes(1);
    } finally {
      await service.close();
    }
    expect(next.queue.close).toHaveBeenCalledTimes(1);
    expect(next.worker.close).toHaveBeenCalledTimes(1);
  },
);

it('clears expired sessions and polls the inbox while Redis is still connecting', async () => {
  const { queue, worker } = pair();
  const ready = deferred<void>();
  queue.waitUntilReady.mockReturnValue(ready.promise);
  const row = { id, status: 'PENDING', expiresAt: new Date(+now - 1), sequence: 1 };
  const receipts = {
    findMany: jest.fn().mockResolvedValueOnce([]).mockResolvedValueOnce([row]),
    findFirst: jest.fn().mockResolvedValue(row),
    updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    deleteMany: jest.fn().mockResolvedValue({ count: 1 }),
  };
  const tx = {
    wechatSubscriptionReceipt: receipts,
    wechatSubscriptionPreference: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
  };
  const { service, inbox } = start({
    ...tx,
    lockProfiles: jest.fn(),
    $transaction: (work: (client: typeof tx) => Promise<void>) => work(tx),
  });
  await jest.advanceTimersByTimeAsync(5000);
  expect(receipts.updateMany).toHaveBeenCalledWith({
    where: { id, sequence: 1, status: 'PENDING' },
    data: { status: 'UNKNOWN', sessionRef: null, nextCheckAt: null },
  });
  expect(receipts.deleteMany).toHaveBeenCalledTimes(1);
  expect(inbox).toHaveBeenCalledTimes(2);
  expect(queueCtor).toHaveBeenCalledTimes(1);
  await service.close();
  ready.resolve();
  await jest.advanceTimersByTimeAsync(10000);
  expect(receipts.findMany).toHaveBeenCalledTimes(2);
  expect(queue.addBulk).not.toHaveBeenCalled();
  expect(worker.run).not.toHaveBeenCalled();
  expect(worker.close).toHaveBeenCalledTimes(1);
  expect(queue.close).toHaveBeenCalledTimes(1);
});

it('never overlaps sweeps or rebuilds during disposal and waits for both on shutdown', async () => {
  const { queue, worker } = pair();
  worker.waitUntilReady.mockRejectedValue(new Error('INFO unavailable'));
  const disposed = deferred<void>();
  queue.close.mockReturnValue(disposed.promise);
  const pending = deferred<void>();
  const sweep = jest.spyOn(consent, 'expireReceipts').mockReturnValue(pending.promise);
  const due = jest.spyOn(consent, 'dueReceipts').mockResolvedValue([{ id }]);
  const { service } = start();
  await jest.advanceTimersByTimeAsync(10000);
  expect(sweep).toHaveBeenCalledTimes(1);
  expect(queueCtor).toHaveBeenCalledTimes(1);
  const closed = jest.fn();
  const shutdown = service.close().then(closed);
  disposed.resolve();
  await jest.advanceTimersByTimeAsync(5000);
  expect(closed).not.toHaveBeenCalled();
  pending.resolve();
  await shutdown;
  await jest.advanceTimersByTimeAsync(5000);
  expect(due).not.toHaveBeenCalled();
  expect(queue.close).toHaveBeenCalledTimes(1);
  expect(worker.close).toHaveBeenCalledTimes(1);
  expect(queueCtor).toHaveBeenCalledTimes(1);
  expect(queue.addBulk).not.toHaveBeenCalled();
});

it('alternates checks and the highest-priority send in the single notification queue', async () => {
  const { worker, queue } = pair();
  const { service } = startWithPendingReceipt(1);
  const first = deferred<void>();
  const order: string[] = [];
  const { WechatDelivery } = await import('@/modules/notifications/wechat-delivery');
  jest.spyOn(WechatDelivery.prototype, 'deliver').mockImplementation(async () => {
    order.push('send');
    return undefined;
  });
  jest.spyOn(consent, 'checkConsent').mockImplementation(async () => {
    order.push('check');
    await first.promise;
  });
  const job = { name: 'consent', data: { tenantId, id }, id: tenantId + '-' + id };
  const waiting = [job];
  const dispatch = {
    ...job,
    name: 'send',
    id: 'send-' + job.id,
    priority: 1,
    opts: { priority: 1 },
  };
  const promote = jest.fn().mockImplementationOnce(async () => waiting.unshift(dispatch));
  const keys = {
    meta: 'meta',
    prioritized: 'priority',
    delayed: 'delayed',
    wait: 'wait',
    marker: 'marker',
    '': 'prefix:',
  };
  Object.assign(queue, { keys });
  Object.assign(queueCtor.mock.calls[0][1].connection, { eval: promote });
  try {
    await jest.advanceTimersByTimeAsync(0);
    expect(queueCtor.mock.calls.map(([name]) => name)).toEqual(['notifications']);
    expect(workerCtor.mock.calls.map(([name]) => name)).toEqual(['notifications']);
    expect(workerCtor.mock.calls[0][2].concurrency).toBe(1);
    const processJob = workerCtor.mock.calls[0][1];
    const checking = processJob(job);
    await jest.advanceTimersByTimeAsync(0);
    expect(order).toEqual(['check']);
    expect(promote).not.toHaveBeenCalled();
    first.resolve();
    await checking;
    expect(promote).toHaveBeenCalledTimes(1);
    expect(promote).toHaveBeenCalledWith(
      expect.stringContaining("redis.call('RPUSH', KEYS[4], id)"),
      6,
      'meta',
      'priority',
      'delayed',
      'wait',
      'marker',
      'prefix:',
    );
    await processJob(waiting.shift(), 'lock');
    await processJob(waiting.shift(), 'lock');
    expect(order).toEqual(['check', 'send', 'check']);
    expect(worker.run).toHaveBeenCalledTimes(1);
  } finally {
    first.resolve();
    await service.close();
  }
  expect(queue.close).toHaveBeenCalledTimes(1);
  expect(worker.close).toHaveBeenCalledTimes(1);
});

it.each([1, 3])(
  'restores priority %i before returning a legacy promoted send to the ready pool',
  async (priority) => {
    pair();
    const { service } = startWithPendingReceipt(1);
    const { WechatDelivery } = await import('@/modules/notifications/wechat-delivery');
    jest.spyOn(WechatDelivery.prototype, 'deliver').mockResolvedValue('requeue');
    const steps: string[] = [];
    const changePriority = jest.fn(async () => steps.push('restore'));
    const moveToDelayed = jest.fn();
    const moveToWait = jest.fn(async () => steps.push('ready'));
    const job = {
      name: 'send',
      data: { tenantId, id },
      id: 'send-' + tenantId + '-' + id,
      priority: 0,
      opts: { priority },
      changePriority,
      moveToDelayed,
      moveToWait,
    };
    try {
      await jest.advanceTimersByTimeAsync(0);
      const processJob = workerCtor.mock.calls[0][1];
      const { WaitingError } = await import('bullmq');
      await expect(processJob(job, 'lock')).rejects.toBeInstanceOf(WaitingError);
      expect(steps).toEqual(['restore', 'ready']);
      expect(changePriority).toHaveBeenCalledWith({ priority });
      expect(moveToWait).toHaveBeenCalledWith('lock');
      expect(moveToDelayed).not.toHaveBeenCalled();
    } finally {
      await service.close();
    }
  },
);

it('bounds post-commit dispatch publication and reconnects with the same job ID', async () => {
  const first = pair().queue;
  first.addBulk.mockReturnValue(deferred<void>().promise);
  const next = pair().queue;
  const publisher = new DispatchPublisher(new ConfigService());
  const publish = () => requestContext.runForTenant(tenantId, () => publisher.publish([id]));
  try {
    const pending = publish();
    await jest.advanceTimersByTimeAsync(redisTimeoutMs);
    await expect(pending).resolves.toBeUndefined();
    expect(first.close).toHaveBeenCalledTimes(1);
    await publish();
    expect(next.addBulk).toHaveBeenCalledWith([
      {
        name: 'send',
        data: { tenantId, id },
        opts: {
          jobId: 'send-' + tenantId + '-' + id,
          priority: 1,
          removeOnComplete: true,
          removeOnFail: true,
        },
      },
    ]);
    expect(first.addBulk.mock.calls).toEqual(next.addBulk.mock.calls);
    expect(workerCtor).not.toHaveBeenCalled();
  } finally {
    await publisher.onModuleDestroy();
  }
});
