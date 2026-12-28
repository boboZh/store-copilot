import Redis from 'ioredis';
import { PrismaService } from '@/infra/prisma/prisma.service';
import { AiContext, AiContextService } from '@/modules/ai/ai-context';
import { AiProcessor, AiRuntime } from '@/modules/ai/ai-processor';
import type { Round } from '@/modules/ai/ai-access';
import * as queue from '@/modules/ai/ai-queue';
import { AiWatchdog } from '@/modules/ai/ai-watchdog';
import * as notifications from '@/modules/notifications/notification-worker';
import { startAiWorker, startWorkers } from '@/worker';

const job: Round = {
  attempt: 1,
  tenantId: 'tenant-1',
  sourceId: '00000000-0000-4000-8000-000000000007',
  stream: 'B',
  retryCount: 1,
};

function setup() {
  const ctx: AiContext = {
    stream: 'B',
    transcript: '先收集意见，由我负责',
    referenceTime: '2026-12-24T00:01:00+08:00',
    storeName: '杭州店',
    stage: 'REGULAR',
    inspectMode: 'REMOTE',
    categories: [
      {
        id: 'cat',
        code: 'OTHER',
        name: '其他巡查事项',
        workstream: 'B',
        items: [
          {
            id: 'tag',
            category_id: 'cat',
            name: '其他',
            sort_order: 0,
            is_default_other: true,
            prompt_hint: null,
            status: 'ENABLED',
          },
        ],
      },
    ],
    people: new Map([
      [
        'S1',
        {
          membershipId: 'supervisor-id',
          name: '张敏',
          execute: ['SOP_SUGGESTION'],
          evaluate: false,
        },
      ],
    ]),
  };
  const raw = JSON.stringify({
    inspect_mode: 'ONSITE',
    cards: [
      {
        category: '其他巡查事项',
        tags: ['其他'],
        risk_level: 'NEUTRAL',
        summary: '收集意见',
        free_keywords: ['流程优化'],
        generate_action: true,
        suggested_action_type: 'SOP_SUGGESTION',
        assignee_ref: 'S1',
        target_refs: [],
        deadline_at: null,
        execution_due_at: null,
      },
    ],
  });
  const load = jest.fn().mockResolvedValue(ctx);
  const current = jest.fn().mockResolvedValue(true);
  const accept = jest.fn().mockResolvedValue(undefined);
  const generate = jest.fn<ReturnType<AiRuntime['generate']>, Parameters<AiRuntime['generate']>>(
    async (_, validate) => validate(raw),
  );
  const processor = new AiProcessor({ load, current } as unknown as AiContextService);
  return {
    load,
    current,
    accept,
    generate,
    process: () => processor.process(job, { generate, accept }, Date.now() + 5000),
  };
}

it('starts no worker without a model and a result handler', async () => {
  await expect(startAiWorker({} as AiRuntime)).rejects.toThrow(/需要/);
});

describe('worker startup and shutdown', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  function boot(redisOnBoot = true) {
    jest.replaceProperty(process, 'env', {
      ...process.env,
      DB_CONNECT_ON_BOOT: 'false',
      REDIS_CONNECT_ON_BOOT: String(redisOnBoot),
    });
    const connect = jest.spyOn(Redis.prototype, 'connect').mockResolvedValue(undefined);
    const disconnect = jest.spyOn(Redis.prototype, 'disconnect');
    const destroyDb = jest.spyOn(PrismaService.prototype, 'onModuleDestroy');
    const startWatchdog = jest.spyOn(AiWatchdog.prototype, 'start').mockReturnValue(undefined);
    const waitUntilReady = jest.fn().mockResolvedValue(undefined);
    const close = jest.fn().mockResolvedValue(undefined);
    const consumer = jest.spyOn(queue, 'createAiConsumer').mockReturnValue({
      waitUntilReady,
      close,
    } as unknown as ReturnType<typeof queue.createAiConsumer>);
    const start = () => startAiWorker({ accept: jest.fn() });
    return {
      start,
      connect,
      disconnect,
      destroyDb,
      startWatchdog,
      consumer,
      waitUntilReady,
      close,
    };
  }

  it.each([
    [false, false],
    [false, true],
    [true, false],
    [true, true],
  ])('initializes and closes AI=%s and notifications=%s independently', async (ai, notify) => {
    const s = boot(false);
    Object.assign(process.env, {
      ENABLE_AI_WORKER: String(ai),
      ENABLE_NOTIFICATION_WORKER: String(notify),
      TEXT_API_KEY: '',
      TEXT_MODEL_MAJOR: '',
      AI_WORKER_CONCURRENCY: '4',
      NOTIFICATION_WORKER_CONCURRENCY: '2',
    });
    const close = jest.fn().mockResolvedValue(undefined);
    const start = jest.spyOn(notifications, 'notificationWorker').mockReturnValue({ close });
    const worker = await startWorkers();
    try {
      expect(start).toHaveBeenCalledTimes(Number(notify));
      expect(s.consumer).toHaveBeenCalledTimes(Number(ai));
      expect(s.startWatchdog).toHaveBeenCalledTimes(Number(ai));
      if (ai) expect(s.consumer.mock.calls[0][0].get('AI_WORKER_CONCURRENCY')).toBe(4);
      if (notify) expect(start.mock.calls[0][0].get('NOTIFICATION_WORKER_CONCURRENCY')).toBe(2);
      if (ai && notify)
        expect(start.mock.invocationCallOrder[0]).toBeLessThan(
          s.consumer.mock.invocationCallOrder[0],
        );
    } finally {
      await Promise.all([worker.close(), worker.close()]);
    }
    expect(s.destroyDb).toHaveBeenCalledTimes(Number(ai || notify));
    expect(s.close).toHaveBeenCalledTimes(Number(ai));
    expect(close).toHaveBeenCalledTimes(Number(notify));
  });

  it('disconnects the failed Redis client before reporting startup failure', async () => {
    const s = boot();
    s.connect.mockRejectedValue(new Error('redis offline'));
    await expect(s.start()).rejects.toThrow('redis offline');
    expect(s.disconnect).toHaveBeenCalledTimes(1);
    expect(s.disconnect.mock.contexts[0]).toBe(s.connect.mock.contexts[0]);
    expect(s.destroyDb).toHaveBeenCalledTimes(1);
    expect(s.consumer).not.toHaveBeenCalled();
    expect(s.startWatchdog).not.toHaveBeenCalled();
  });

  it('closes the context when consumer construction fails after connecting', async () => {
    const s = boot();
    s.consumer.mockImplementation(() => {
      throw new Error('consumer failed');
    });
    await expect(s.start()).rejects.toThrow('consumer failed');
    expect(s.connect).toHaveBeenCalledTimes(1);
    expect(s.disconnect).toHaveBeenCalledTimes(1);
    expect(s.destroyDb).toHaveBeenCalledTimes(1);
  });

  it('forces a failed startup closed and removes its process handlers', async () => {
    const before = [process.listeners('SIGTERM'), process.listeners('SIGINT')];
    const s = boot();
    s.waitUntilReady.mockRejectedValue(new Error('queue unavailable'));
    await expect(s.start()).rejects.toThrow('queue unavailable');
    expect(s.close).toHaveBeenCalledWith(true);
    expect(s.startWatchdog).not.toHaveBeenCalled();
    expect(s.disconnect).toHaveBeenCalledTimes(1);
    expect([process.listeners('SIGTERM'), process.listeners('SIGINT')]).toEqual(before);
  });

  it('stops during queue reconnect without waiting for readiness', async () => {
    const before = process.listeners('SIGTERM');
    const s = boot();
    s.waitUntilReady.mockImplementation(() => {
      const shutdown = process.listeners('SIGTERM').find((handler) => !before.includes(handler));
      if (!shutdown) throw new Error('missing worker signal handler');
      shutdown('SIGTERM');
      return new Promise(() => {});
    });
    await s.start();
    expect(s.close).toHaveBeenCalledWith(true);
    expect(s.startWatchdog).not.toHaveBeenCalled();
    expect(s.disconnect).toHaveBeenCalledTimes(1);
    expect(process.listeners('SIGTERM')).toEqual(before);
  });

  it('honors lazy connections and drains a ready consumer exactly once', async () => {
    const s = boot(false);
    const worker = await s.start();
    await Promise.all([worker.close(), worker.close()]);
    expect(s.connect).not.toHaveBeenCalled();
    expect(s.startWatchdog).toHaveBeenCalledTimes(1);
    expect(s.close).toHaveBeenCalledTimes(1);
    expect(s.close).toHaveBeenCalledWith(false);
    expect(s.disconnect).toHaveBeenCalledTimes(1);
  });
});

it('hands only validated cards to the writer and awaits acknowledgement', async () => {
  const s = setup();
  await s.process();
  expect(s.generate).toHaveBeenCalledTimes(1);
  expect(s.current).toHaveBeenCalledWith(job);
  const [source, result] = s.accept.mock.calls[0];
  expect(source).toEqual(job);
  expect(result).toMatchObject({
    stream: 'B',
    inspectMode: 'REMOTE',
    cards: [
      {
        categoryId: 'cat',
        tagItemIds: ['tag'],
        assignee: { membershipId: 'supervisor-id', name: '张敏' },
      },
    ],
  });
  expect(JSON.stringify(result)).not.toMatch(/先收集意见，由我负责|transcript|roster/);
  s.accept.mockRejectedValue(new Error('rollback'));
  await expect(s.process()).rejects.toThrow('rollback');
});

it('drops obsolete work before generation and stale responses before handoff', async () => {
  const s = setup();
  s.load.mockResolvedValueOnce(null);
  await s.process();
  expect(s.generate).not.toHaveBeenCalled();
  s.current.mockResolvedValue(false);
  await s.process();
  expect(s.generate).toHaveBeenCalledTimes(1);
  expect(s.accept).not.toHaveBeenCalled();
});

it('never acknowledges invalid or misrouted output', async () => {
  const s = setup();
  s.generate.mockImplementationOnce(async (_, validate) =>
    validate('{"cards":[],"override":true}'),
  );
  await expect(s.process()).rejects.toThrow(/结构化/);
  s.generate.mockResolvedValueOnce({ stream: 'A', cards: [] });
  await expect(s.process()).rejects.toThrow(/轨道/);
  s.generate.mockResolvedValueOnce({ stream: 'B', inspectMode: 'REMOTE', cards: [] });
  await expect(s.process()).rejects.toThrow(/本次校验/);
  expect(s.accept).not.toHaveBeenCalled();
});
