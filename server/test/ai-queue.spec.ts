import { ConfigService } from '@nestjs/config';
import { requestContext } from '@/common/context/request-context';
import { AiJob, AiQueue, consume, jobId } from '@/modules/ai/ai-queue';

const data: AiJob = {
  tenantId: '00000000-0000-4000-8000-000000000006',
  stream: 'A',
  sourceId: '00000000-0000-4000-8000-000000000001',
  retryCount: 0,
};
const job = { name: 'extract', id: jobId(data), data };

it('deduplicates only the same tenant, track, source and business attempt', () => {
  const variants: AiJob[] = [
    data,
    { ...data, tenantId: '00000000-0000-4000-8000-000000000007' },
    { ...data, stream: 'B' },
    { ...data, retryCount: 1 },
    { ...data, sourceId: '00000000-0000-4000-8000-000000000002' },
  ];
  expect(new Set(variants.map(jobId)).size).toBe(5);
});

it('does not connect for missing tenant, invalid source or invalid attempt', async () => {
  const queue = new AiQueue(new ConfigService());
  await expect(queue.enqueue('A', data.sourceId, 0)).rejects.toThrow(/租户/);
  await requestContext.runForTenant('00000000-0000-4000-8000-000000000006', async () => {
    await expect(queue.enqueue('B', 'not-a-uuid', 0)).rejects.toThrow();
    await expect(queue.enqueue('A', data.sourceId, -1)).rejects.toThrow();
  });
  await queue.onModuleDestroy();
});

it.each([
  { ...job, name: 'notify' },
  { ...job, id: 'different' },
  { ...job, data: { ...data, tenantId: '00000000-0000-4000-8000-000000000007' } },
  { ...job, data: { ...data, rawText: 'not allowed' } },
  { ...job, data: { ...data, retryCount: 0.5 } },
  { ...job, data: { ...data, stream: 'C' } },
  { ...job, data: { ...data, tenantId: 'bad:key' } },
])('rejects wrong job metadata before creating a context %#', async (invalid) => {
  const run = jest.fn();
  await expect(consume(invalid, run)).rejects.toThrow(/信封/);
  expect(run).not.toHaveBeenCalled();
});

it('isolates simultaneous workers and exposes no business result in Redis', async () => {
  await Promise.all(
    ['00000000-0000-4000-8000-000000000008', '00000000-0000-4000-8000-000000000009'].map(
      async (tenantId) => {
        const other = { ...data, tenantId };
        await expect(
          consume({ ...job, id: jobId(other), data: other }, async () => {
            await new Promise((resolve) => setImmediate(resolve));
            expect(requestContext.requireTenant()).toBe(tenantId);
            expect(requestContext.get()?.member).toBeUndefined();
          }),
        ).resolves.toBeUndefined();
      },
    ),
  );
  expect(requestContext.get()).toBeUndefined();
});

it('never sends the underlying exception to BullMQ', async () => {
  await expect(
    consume(job, async () => {
      throw new Error('private input');
    }),
  ).rejects.toThrow(/^AI 任务处理失败$/);
});

it('disposes a rejected initialization once and shares a fresh queue on recovery', async () => {
  const close = jest.fn().mockResolvedValue(undefined);
  const state = jest.fn().mockResolvedValue('waiting');
  let attempts = 0;
  const ctor = jest.fn(() => {
    const ready =
      ++attempts === 1 ? Promise.reject(new Error('INFO timeout')) : Promise.resolve({});
    return { waitUntilReady: () => ready, on: jest.fn(), close, getJobState: state };
  });
  jest.doMock('bullmq', () => ({ Queue: ctor }));
  let TestQueue!: typeof AiQueue;
  jest.doMock('@/common/context/request-context', () => ({ requestContext }));
  await jest.isolateModulesAsync(async () => {
    TestQueue = (await import('@/modules/ai/ai-queue')).AiQueue;
  });
  const queue = new TestQueue(new ConfigService());
  try {
    await requestContext.runForTenant(data.tenantId, async () => {
      const results = await Promise.allSettled([queue.state(data), queue.state(data)]);
      expect(results.map((r) => r.status)).toEqual(['rejected', 'rejected']);
      expect(close).toHaveBeenCalledTimes(1);
      await expect(queue.state(data)).resolves.toBe('waiting');
      expect(ctor).toHaveBeenCalledTimes(2);
    });
  } finally {
    await queue.onModuleDestroy();
    jest.dontMock('bullmq');
    jest.dontMock('@/common/context/request-context');
  }
});
