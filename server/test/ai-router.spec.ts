import { Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { RedisService } from '@/infra/redis/redis.service';
import { AiRuntime, Extraction } from '@/modules/ai/ai-processor';
import { LlmRouterService } from '@/modules/ai/llm-router.service';

const request = { messages: [{ role: 'user', content: '私密原文' }] } as unknown as Parameters<
  AiRuntime['generate']
>[0];
const cards: Extraction = { stream: 'A', cards: [] };
const answer = (content = 'valid', finish_reason = 'stop') =>
  Response.json({
    choices: [{ message: { content }, finish_reason }],
    usage: { prompt_tokens: 4, completion_tokens: 6, secret: '不可记录' },
  });

function setup(overrides = {}) {
  const preferred = jest.fn().mockResolvedValue(null);
  const acquire = jest.fn().mockResolvedValue({ id: 'call', probe: false });
  const record = jest.fn().mockResolvedValue('normal');
  const redis = { modelHealth: { preferred, acquire, record } } as unknown as RedisService;
  const config = new ConfigService({
    TEXT_BASE_URL: 'https://first.example/v1/',
    TEXT_API_KEY: 'primary-secret',
    TEXT_MODEL_MAJOR: 'fast',
    TEXT_BACKUP_BASE_URL: 'https://second.example/v1',
    TEXT_BACKUP_API_KEY: 'backup-secret',
    TEXT_MODEL_FALLBACK_1: 'slow',
    ...overrides,
  });
  const router = new LlmRouterService(config, redis);
  const send = jest.spyOn(global, 'fetch').mockImplementation(async () => answer());
  const log = jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
  jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  const validate = jest.fn((text: string) => {
    if (text !== 'valid') throw new Error('私密错误');
    return cards;
  });
  return {
    send,
    log,
    validate,
    preferred,
    acquire,
    record,
    run: (deadline?: number) => router.generate(request, validate, deadline),
  };
}
afterEach(() => {
  jest.restoreAllMocks();
  jest.useRealTimers();
});

it.each([429, 500, 503, 408, 401, 403, 400])(
  'routes away from HTTP %i and separates configuration errors',
  async (status) => {
    const s = setup();
    s.send.mockResolvedValueOnce(new Response('私密错误', { status }));
    await expect(s.run()).resolves.toBe(cards);
    expect(s.send.mock.calls.map(([url]) => url)).toEqual([
      'https://first.example/v1/chat/completions',
      'https://second.example/v1/chat/completions',
    ]);
    expect(s.send.mock.calls[1][1]).toMatchObject({
      headers: { Authorization: 'Bearer backup-secret' },
      redirect: 'error',
    });
    expect(s.record.mock.calls.map((c) => c[2])).toEqual([
      status < 500 && ![408, 429].includes(status) ? 'neutral' : 'failure',
      'success',
    ]);
    expect(s.log.mock.calls[1][0]).toMatchObject({
      provider: 'second.example',
      model: 'slow',
      tokens: 10,
      parse_success: true,
      latency_ms: expect.any(Number),
      p95_ms: expect.any(Number),
    });
    expect(JSON.stringify([s.log.mock.calls, s.record.mock.calls])).not.toMatch(
      /私密|secret|不可记录/,
    );
  },
);

it.each([
  () => answer(''),
  () => answer('valid', 'length'),
  () => answer('bad schema'),
  () => new Response('not json'),
  () => {
    throw new Error('network');
  },
])('switches to backup after invalid output or transport failure %#', async (first) => {
  const s = setup();
  s.send.mockImplementationOnce(async () => first());
  await expect(s.run()).resolves.toBe(cards);
  expect(s.record.mock.calls.map((c) => c[2])).toEqual(['failure', 'success']);
  expect(s.log.mock.calls[0][0]).toMatchObject({ parse_success: false });
});

it('aborts slow response bodies at 10s, including after headers', async () => {
  jest.useFakeTimers();
  const s = setup();
  s.send.mockImplementationOnce(
    async (_, options) =>
      ({
        ok: true,
        json: () =>
          new Promise((_, reject) =>
            options?.signal?.addEventListener('abort', () => reject(new Error())),
          ),
      }) as Response,
  );
  const result = s.run();
  await jest.advanceTimersByTimeAsync(9999);
  expect(s.send).toHaveBeenCalledTimes(1);
  await jest.advanceTimersByTimeAsync(1);
  await expect(result).resolves.toBe(cards);
  expect(s.log.mock.calls[0][0]).toMatchObject({
    reason: 'timeout',
    latency_ms: 10000,
    p95_over_target: true,
  });
  expect(s.record.mock.calls[0][2]).toBe('failure');
});

it('stops at the remaining batch budget without penalizing the model', async () => {
  jest.useFakeTimers();
  const s = setup();
  s.send.mockImplementationOnce(
    (_, options) =>
      new Promise((_, reject) =>
        options?.signal?.addEventListener('abort', () => reject(new Error())),
      ),
  );
  const result = expect(s.run(Date.now() + 150)).rejects.toMatchObject({ retryable: false });
  await jest.advanceTimersByTimeAsync(150);
  await result;
  expect(s.send).toHaveBeenCalledTimes(1);
  expect(s.record.mock.calls[0][2]).toBe('neutral');
});

it('honors a hot preference change and skips open circuits', async () => {
  const s = setup({ TEXT_PREFERRED: 'backup' });
  await s.run();
  s.preferred.mockResolvedValue('primary');
  await s.run();
  expect(s.send.mock.calls.map((c) => c[0])).toEqual([
    'https://second.example/v1/chat/completions',
    'https://first.example/v1/chat/completions',
  ]);
  s.acquire.mockResolvedValue(null);
  await expect(s.run()).rejects.toMatchObject({ retryable: false });
  expect(s.send).toHaveBeenCalledTimes(2);
});
it('never sends a primary credential to a backup override or accepts plain HTTP', async () => {
  const s = setup({ TEXT_BASE_URL: 'http://a.example', TEXT_BACKUP_API_KEY: '' });
  await expect(s.run()).rejects.toMatchObject({ retryable: false });
  expect(s.send).not.toHaveBeenCalled();
});
it('tries identical channels only once and marks transient failure as retryable', async () => {
  const s = setup({
    TEXT_BACKUP_BASE_URL: '',
    TEXT_BACKUP_API_KEY: '',
    TEXT_MODEL_FALLBACK_1: 'fast',
  });
  s.send.mockRejectedValue(new Error('network'));
  await expect(s.run()).rejects.toMatchObject({ retryable: true });
  expect(s.send).toHaveBeenCalledTimes(1);
});

it('delivers validated data despite a failed health write and redacts the cause', async () => {
  const s = setup();
  s.record.mockRejectedValueOnce(new Error('私密错误'));
  await expect(s.run()).resolves.toBe(cards);
  expect(s.send).toHaveBeenCalledTimes(1);
  expect(Logger.prototype.warn).toHaveBeenCalled();
  expect(JSON.stringify(jest.mocked(Logger.prototype.warn).mock.calls)).not.toMatch(/私密|secret/);
});

it('still requires an independent backup permit after a failed primary health write', async () => {
  const s = setup();
  s.send.mockResolvedValueOnce(new Response('', { status: 429 }));
  s.record.mockRejectedValueOnce(new Error('redis unavailable'));
  await expect(s.run()).resolves.toBe(cards);
  expect(s.acquire).toHaveBeenCalledTimes(2);
  expect(s.send).toHaveBeenCalledTimes(2);
});
