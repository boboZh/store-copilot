import { requestContext } from '@/common/context/request-context';
import { PrismaService } from '@/infra/prisma/prisma.service';
import { AiBatchService, Batch, deadlineOf } from '@/modules/ai/ai-batch';
import { AiProcessor, AiRuntime } from '@/modules/ai/ai-processor';
import type { AiJob } from '@/modules/ai/ai-queue';
import { LlmRouterService, RouteUnavailable } from '@/modules/ai/llm-router.service';

const job: AiJob = { stream: 'A', tenantId: 'one', sourceId: 'memo', retryCount: 3 };
const pending: Batch = {
  id: 'memo',
  aiRetryCount: 3,
  aiAttemptCount: 0,
  aiBatchStartedAt: new Date(0),
  aiExecutionStartedAt: null,
};
beforeEach(() => {
  jest.useFakeTimers({ now: 1000 });
});
afterEach(() => {
  jest.useRealTimers();
});
function setup(initial: Batch = pending, stream: AiJob['stream'] = 'A') {
  const source = { ...job, stream };
  let row = { ...initial };
  const updateManyAndReturn = jest.fn().mockImplementation(({ data }) => {
    row = { ...row, ...data };
    return [row];
  });
  const updateMany = jest.fn().mockResolvedValue({ count: 1 });
  const findFirst = jest.fn().mockImplementation(() => row);
  const table = { findFirst, updateMany, updateManyAndReturn };
  const tx = {
    voiceMemo: stream === 'A' ? table : null,
    inspectionSession: stream === 'B' ? table : null,
  };
  const db = { ...tx, $transaction: jest.fn(async (work) => work(tx)) } as unknown as PrismaService;
  const generate = jest.fn().mockResolvedValue({ stream, cards: [] });
  const process = jest.fn(async (input: AiJob, runtime: AiRuntime) => {
    const result = await runtime.generate({} as Parameters<AiRuntime['generate']>[0], jest.fn());
    await runtime.accept(input, result);
  });
  const service = new AiBatchService(
    db,
    { process } as unknown as AiProcessor,
    { generate } as unknown as LlmRouterService,
  );
  const accept = jest.fn().mockResolvedValue(undefined);
  const run = () => requestContext.runForTenant('one', () => service.run(source, { accept }));
  return { run, generate, process, accept, updateManyAndReturn, updateMany, findFirst, tx };
}
it('takes the earlier absolute deadline including a long queue', () => {
  expect(deadlineOf(pending)).toBe(180000);
  expect(deadlineOf({ ...pending, aiExecutionStartedAt: new Date(70000) })).toBe(180000);
  expect(deadlineOf({ ...pending, aiExecutionStartedAt: new Date(5000) })).toBe(125000);
});
it.each(['A', 'B'] as const)(
  'reserves rounds before calling the router and keeps the same execution start for %s',
  async (stream) => {
    const s = setup(pending, stream);
    s.generate.mockImplementationOnce(async () => {
      jest.advanceTimersByTime(20000);
      throw new RouteUnavailable(true);
    });
    await s.run();
    expect(s.generate.mock.calls.map((c) => c[2])).toEqual([121000, 121000]);
    expect(s.updateManyAndReturn.mock.calls.map((c) => c[0].data.aiAttemptCount)).toEqual([1, 2]);
    expect(s.accept.mock.calls[0][2]).toBe(s.tx);
    expect(s.updateMany.mock.calls[0][0].where).toMatchObject({
      aiAttemptCount: 2,
      aiRetryCount: 3,
      aiStatus: stream === 'A' ? 'PENDING' : 'PROCESSING',
    });
  },
);
it.each([0, 1, 2])(
  'cannot exceed two durable reservations after recovery from round %i',
  async (aiAttemptCount) => {
    const s = setup({
      ...pending,
      aiExecutionStartedAt: aiAttemptCount ? new Date(100) : null,
      aiAttemptCount,
    });
    s.generate.mockRejectedValue(new RouteUnavailable(true));
    await s.run();
    expect(s.generate).toHaveBeenCalledTimes(2 - aiAttemptCount);
    expect(s.updateMany.mock.calls[0][0]).toMatchObject({
      where: { aiAttemptCount: 2 },
      data: { aiStatus: 'FAILED' },
    });
    expect(s.accept).not.toHaveBeenCalled();
  },
);
it('does not retry a permanent failure', async () => {
  const s = setup();
  s.generate.mockRejectedValue(new RouteUnavailable(false));
  await s.run();
  expect(s.generate).toHaveBeenCalledTimes(1);
  expect(s.updateMany.mock.calls[0][0].data.aiStatus).toBe('FAILED');
});
it('drops obsolete jobs and concurrent claim losers', async () => {
  const s = setup();
  s.findFirst.mockResolvedValueOnce(null);
  await s.run();
  s.updateManyAndReturn.mockResolvedValueOnce([]);
  await s.run();
  expect(s.generate).not.toHaveBeenCalled();
  expect(s.updateMany).not.toHaveBeenCalled();
});
it('does not hand a stale result to the writer', async () => {
  const s = setup();
  s.updateMany.mockResolvedValueOnce({ count: 0 });
  await s.run();
  expect(s.accept).not.toHaveBeenCalled();
});
it('rejects a writer that does not advance status in its transaction', async () => {
  const s = setup();
  s.findFirst.mockResolvedValueOnce(pending).mockResolvedValueOnce(null);
  await expect(s.run()).rejects.toThrow(/未完成/);
  expect(s.updateMany.mock.calls[1][0].data.aiStatus).toBe('FAILED');
});
it('does not start after 180 seconds even with no prior attempt', async () => {
  jest.setSystemTime(180000);
  const s = setup();
  await s.run();
  expect(s.generate).not.toHaveBeenCalled();
  expect(s.updateMany.mock.calls[0][0].data.aiStatus).toBe('FAILED');
});
it('does not fail at 60s, expires a hung round at 120s and fences late delivery', async () => {
  const s = setup();
  let complete!: () => void;
  s.generate.mockImplementationOnce(
    () =>
      new Promise<void>((resolve) => {
        complete = resolve;
      }),
  );
  const done = s.run();
  await jest.advanceTimersByTimeAsync(60000);
  expect(s.updateMany).not.toHaveBeenCalled();
  await jest.advanceTimersByTimeAsync(60000);
  await done;
  expect(s.updateMany.mock.calls[0][0].data.aiStatus).toBe('FAILED');
  complete();
  await jest.advanceTimersByTimeAsync(1);
  expect(s.accept).not.toHaveBeenCalled();
});
