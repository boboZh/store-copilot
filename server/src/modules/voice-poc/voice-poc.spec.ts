import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import Fastify, { type FastifyInstance } from 'fastify';
import WebSocket, { WebSocketServer } from 'ws';
import { registerVoicePoc } from './voice-poc';
import type { VoiceEvent } from '../voice/dashscope-stream';

const token = 'test-voice-poc-token-at-least-24';
const major = { model: 'qwen-audio-3.1-asr-flash-message', vocabularyId: 'major-vocabulary' };
const backup = { model: 'fun-asr-realtime', vocabularyId: 'backup-vocabulary' };

describe('Voice streaming proxy', () => {
  let app: FastifyInstance;
  let cloud: WebSocketServer;
  let client: WebSocket;
  let url: string;
  const sockets: WebSocket[] = [];
  const received: (string | Buffer)[][] = [];
  const events: VoiceEvent[] = [];
  const timeouts = { start: 1000, result: 1000, finish: 1000 };

  beforeEach(async () => {
    sockets.length = received.length = events.length = 0;
    timeouts.start = timeouts.result = timeouts.finish = 1000;
    cloud = new WebSocketServer({ port: 0, host: '127.0.0.1' });
    await once(cloud, 'listening');
    cloud.on('connection', (socket, request) => {
      sockets.push(socket);
      const messages: (string | Buffer)[] = [];
      received.push(messages);
      expect(request.headers.authorization).toBe('Bearer test-api-key');
      socket.on('message', (data, binary) => {
        messages.push(binary ? Buffer.from(data as Buffer) : data.toString());
      });
    });
    const address = cloud.address();
    if (typeof address === 'string' || address === null) throw new Error('Missing test port');
    app = Fastify();
    await registerVoicePoc(app, {
      token,
      apiKey: 'test-api-key',
      major,
      backup,
      timeouts,
      upstreamUrl: 'ws://127.0.0.1:' + address.port,
    });
    url =
      (await app.listen({ port: 0, host: '127.0.0.1' })).replace('http:', 'ws:') + '/api/poc/voice';
  });

  afterEach(async () => {
    client?.terminate();
    for (const socket of sockets) socket.terminate();
    await app?.close();
    await new Promise<void>((resolve) => cloud.close(() => resolve()));
  });

  async function connect() {
    client = new WebSocket(url, { headers: { authorization: 'Bearer ' + token } });
    client.on('message', (data) => events.push(JSON.parse(data.toString())));
    await until(() => !!received[0]?.length);
  }

  function cloudEvent(event: string, sentence?: object) {
    sockets.at(-1)!.send(
      JSON.stringify({
        header: { event },
        payload: sentence ? { output: { sentence } } : {},
      }),
    );
  }

  async function ready() {
    await connect();
    cloudEvent('task-started');
    await until(() => events.length > 0);
    expect(events).toEqual([{ type: 'ready' }]);
  }

  it('rejects an unauthenticated upgrade before calling the cloud', async () => {
    const response = await app.inject({ url: '/api/poc/voice' });
    expect(response.statusCode).toBe(401);
    expect(sockets).toHaveLength(0);
  });

  it('forwards PCM in order, maps revisions by sentence_id and waits for final results', async () => {
    await ready();
    const run = JSON.parse(received[0][0] as string);
    expect(run.payload.model).toBe(major.model);
    expect(run.payload.parameters).toEqual({
      format: 'pcm',
      sample_rate: 16000,
      heartbeat: true,
      vocabulary_id: major.vocabularyId,
      intermediate_result_enabled: true,
    });
    client.send(Buffer.from([1, 0, 2, 0]));
    client.send(Buffer.from([3, 0]));
    client.send('{"type":"finish"}');
    await until(() => received[0].length === 4);
    expect(received[0][1]).toEqual(Buffer.from([1, 0, 2, 0]));
    expect(received[0][2]).toEqual(Buffer.from([3, 0]));
    expect(JSON.parse(received[0][3] as string).header).toMatchObject({
      action: 'finish-task',
      task_id: run.header.task_id,
    });
    cloudEvent('result-generated', { heartbeat: true });
    cloudEvent('result-generated', {
      sentence_id: 1,
      begin_time: 0,
      text: '牛',
      sentence_end: false,
    });
    cloudEvent('result-generated', {
      sentence_id: 1,
      begin_time: 170,
      text: '牛奶',
      sentence_end: true,
    });
    cloudEvent('task-finished');
    await until(() => events.length === 4);
    expect(events.slice(1)).toEqual([
      { type: 'transcript', segmentId: '1', text: '牛', final: false },
      { type: 'transcript', segmentId: '1', text: '牛奶', final: true },
      { type: 'finished' },
    ]);
    expect(sockets).toHaveLength(1);
  });

  it('forwards Message previews before finish while the client is recording', async () => {
    await ready();
    client.send(Buffer.alloc(3200));
    await until(() => received[0].length === 2);
    for (const text of ['牛', '牛奶']) {
      const count = events.length;
      cloudEvent('result-generated', {
        sentence_id: 1,
        begin_time: 0,
        end_time: null,
        text,
        sentence_end: false,
      });
      await until(() => events.length > count);
      expect(events.at(-1)).toEqual({ type: 'transcript', segmentId: '1', text, final: false });
    }
  });

  it('uses a new task and the backup vocabulary on startup timeout', async () => {
    timeouts.start = 150;
    await connect();
    await until(() => !!received[1]?.length);
    const run = JSON.parse(received[1][0] as string);
    expect(run.header.task_id).not.toBe(JSON.parse(received[0][0] as string).header.task_id);
    expect(run.payload.parameters).not.toHaveProperty('intermediate_result_enabled');
    expect(run.payload).toMatchObject({
      model: backup.model,
      parameters: { vocabulary_id: backup.vocabularyId },
    });
    cloudEvent('task-started');
    await until(() => events.length === 2);
    expect(events).toEqual([{ type: 'fallback', gap: false }, { type: 'ready' }]);
  });

  it('replays only unconfirmed samples and accepts new PCM and finish during failover', async () => {
    await ready();
    client.send(Buffer.concat([Buffer.alloc(32), Buffer.from([4, 5])]));
    await until(() => received[0].length === 2);
    cloudEvent('result-generated', {
      sentence_id: 1,
      begin_time: 0,
      end_time: 1,
      text: '牛奶',
      sentence_end: true,
    });
    await until(() => events.length === 2);
    sockets[0].terminate();
    await until(() => !!received[1]?.length);
    client.send(Buffer.from([6, 7]));
    client.send('{"type":"finish"}');
    cloudEvent('task-started');
    await until(() => received[1].length === 4);
    expect(received[1].slice(1, 3)).toEqual([Buffer.from([4, 5]), Buffer.from([6, 7])]);
    expect(JSON.parse(received[1][3] as string).header.action).toBe('finish-task');
    cloudEvent('result-generated', {
      sentence_id: 1,
      begin_time: 0,
      text: '补货',
      sentence_end: true,
    });
    cloudEvent('task-finished');
    await until(() => events.length === 5);
    expect(events.slice(2)).toEqual([
      { type: 'fallback', gap: false },
      { type: 'transcript', segmentId: 'backup-1', text: '补货', final: true },
      { type: 'finished' },
    ]);
  });

  it.each(['result', 'finish'] as const)(
    'retries a %s timeout without restarting the microphone',
    async (stage) => {
      timeouts[stage] = 120;
      await ready();
      client.send(Buffer.alloc(3200, 8));
      if (stage === 'finish') client.send('{"type":"finish"}');
      await until(() => !!received[1]?.length);
      cloudEvent('task-started');
      await until(() => received[1].length >= 2);
      expect(received[1][1]).toEqual(Buffer.alloc(3200, 8));
      if (stage === 'result') client.send('{"type":"finish"}');
      await until(() => received[1].length === 3);
      cloudEvent('task-finished');
      await until(() => events.length === 3);
      expect(events.map((e) => e.type)).toEqual(['ready', 'fallback', 'finished']);
    },
  );

  it('warns about truncated replay and resumes from live audio without duplicating old text', async () => {
    await ready();
    // Measure the replay window without overflowing the independent 8 s transport buffer.
    for (let i = 0; i < 31; i++) {
      client.send(Buffer.alloc(32000));
      await until(() => received[0].length === i + 2);
    }
    sockets[0].terminate();
    await until(() => !!received[1]?.length);
    expect(events.at(-1)).toEqual({ type: 'fallback', gap: true });
    client.send(Buffer.from([1, 2]));
    cloudEvent('task-started');
    client.send('{"type":"finish"}');
    await until(() => received[1].length >= 3);
    expect(received[1][1]).toEqual(Buffer.from([1, 2]));
    expect(JSON.parse(received[1][2] as string).header.action).toBe('finish-task');
  });

  it('closes the upstream on client disconnect, without failing over', async () => {
    await ready();
    client.close();
    await until(() => sockets[0].readyState === WebSocket.CLOSED);
    expect(sockets).toHaveLength(1);
  });

  it.each([
    { label: 'heartbeats', sentence: { heartbeat: true } },
    {
      label: 'empty interim results',
      sentence: { heartbeat: false, begin_time: 0, text: '', sentence_end: false },
    },
  ])('fails over when speech is followed by $label and silence only', async ({ sentence }) => {
    timeouts.result = 250;
    await ready();
    const speech = Buffer.alloc(3200, 8);
    client.send(speech);
    await until(() => received[0].length === 2);
    cloudEvent('result-generated', sentence);
    client.send(Buffer.alloc(3200));
    await until(() => received[0].length === 3);
    cloudEvent('result-generated', sentence);
    await until(() => !!received[1]?.length);
    cloudEvent('task-started');
    await until(() => received[1].length === 3);
    expect(events).toEqual([{ type: 'ready' }, { type: 'fallback', gap: false }]);
    expect(received[1].slice(1)).toEqual([speech, Buffer.alloc(3200)]);
  });

  describe('sentence deadlines', () => {
    beforeEach(useRecordingClock);
    afterEach(() => {
      jest.useRealTimers();
    });

    const speech = Buffer.alloc(3200, 8);
    const silence = Buffer.alloc(3200);

    async function preview(begin: number, id?: number) {
      const count = events.length;
      cloudEvent('result-generated', {
        sentence_id: id,
        begin_time: begin,
        text: '牛',
        sentence_end: false,
      });
      await until(() => events.length > count);
      expect(events.at(-1)).toMatchObject({ type: 'transcript', final: false });
    }

    async function finalize(begin: number, end?: number | null, id?: number) {
      const count = events.length;
      cloudEvent('result-generated', {
        sentence_id: id,
        begin_time: begin,
        end_time: end,
        text: '牛奶',
        sentence_end: true,
      });
      await until(() => events.length > count);
      expect(events.at(-1)).toMatchObject({ type: 'transcript', final: true });
    }

    async function waitInSilence() {
      const messages = received.at(-1)!;
      for (let i = 0; i < 2; i++) {
        const count = messages.length;
        client.send(silence);
        cloudEvent('result-generated', { heartbeat: true });
        await until(() => messages.length > count);
        jest.advanceTimersByTime(timeouts.result / 2);
      }
    }

    it('fails over and replays unanswered speech after a delayed final', async () => {
      await ready();
      client.send(speech);
      client.send(speech);
      await until(() => received[0].length === 3);
      await finalize(0, 100);
      await waitInSilence();
      await until(() => !!received[1]?.length);
      cloudEvent('task-started');
      await until(() => received[1].length === 4);
      expect(received[1].slice(1)).toEqual([speech, silence, silence]);
      expect(events.at(-1)).toEqual({ type: 'fallback', gap: false });
    });

    it.each(['primary', 'backup'])(
      'times out a pending %s preview after an earlier final without end_time',
      async (model) => {
        await ready();
        if (model === 'backup') {
          cloudEvent('task-failed');
          await until(() => !!received[1]?.length);
          cloudEvent('task-started');
        }
        client.send(Buffer.concat([speech, speech]));
        await until(() => received.at(-1)!.length === 2);
        await preview(0);
        await preview(100);
        await finalize(0, model === 'primary' ? undefined : null);
        await waitInSilence();
        if (model === 'primary') {
          await until(() => !!received[1]?.length);
          expect(events.at(-1)).toEqual({ type: 'fallback', gap: true });
        } else {
          await until(() => client.readyState === WebSocket.CLOSED);
          expect(events.at(-1)?.type).toBe('error');
        }
      },
    );

    it('stops timing after all previews are finalized by sentence_id', async () => {
      await ready();
      client.send(Buffer.concat([speech, speech]));
      await until(() => received[0].length === 2);
      await preview(0, 1);
      await preview(100, 2);
      await finalize(10, undefined, 1);
      await finalize(110, null, 2);
      await waitInSilence();
      client.send('{"type":"finish"}');
      await until(() => received[0].length === 5);
      cloudEvent('task-finished');
      await until(() => events.at(-1)?.type === 'finished');
      expect(sockets).toHaveLength(1);
    });

    it.each(['silent frame', 'silent tail', 'second final', 'missing end'])(
      'keeps the primary open after a final with %s',
      async (scenario) => {
        await ready();
        if (scenario === 'silent tail') {
          client.send(Buffer.concat([speech, silence]));
        } else {
          client.send(speech);
          client.send(scenario === 'second final' ? speech : silence);
        }
        await until(() => received[0].length === (scenario === 'silent tail' ? 2 : 3));
        await finalize(0, scenario === 'missing end' ? undefined : 100);
        if (scenario === 'second final') await finalize(100, 200);
        await waitInSilence();
        const count = received[0].length;
        client.send('{"type":"finish"}');
        await until(() => received[0].length > count);
        cloudEvent('task-finished');
        await until(() => events.at(-1)?.type === 'finished');
        expect(sockets).toHaveLength(1);
      },
    );

    it.each(['live', 'replayed'])('times out unanswered %s backup speech', async (source) => {
      await ready();
      if (source === 'replayed') {
        client.send(Buffer.concat([speech, speech, speech]));
        await until(() => received[0].length === 2);
        await finalize(0, 100);
      }
      cloudEvent('task-failed');
      await until(() => !!received[1]?.length);
      cloudEvent('task-started');
      if (source === 'live') client.send(Buffer.concat([speech, speech]));
      await until(() => received[1].length === 2);
      await finalize(0, 100);
      await waitInSilence();
      await until(() => client.readyState === WebSocket.CLOSED);
      expect(events.at(-1)?.type).toBe('error');
    });

    it('uses the backup time origin for fully confirmed replay', async () => {
      await ready();
      client.send(Buffer.concat([speech, speech]));
      await until(() => received[0].length === 2);
      await finalize(0, 100);
      await preview(100);
      cloudEvent('task-failed');
      await until(() => !!received[1]?.length);
      cloudEvent('task-started');
      await until(() => received[1].length === 2);
      await finalize(0, 100);
      await waitInSilence();
      client.send('{"type":"finish"}');
      await until(() => received[1].length === 5);
      cloudEvent('task-finished');
      await until(() => events.at(-1)?.type === 'finished');
    });

    it('preserves the original finish deadline across a late final', async () => {
      await ready();
      client.send(Buffer.concat([speech, speech]));
      client.send('{"type":"finish"}');
      await until(() => received[0].length === 3);
      jest.advanceTimersByTime(500);
      await finalize(0, 100);
      jest.advanceTimersByTime(timeouts.finish - 500);
      await until(() => !!received[1]?.length);
      expect(events.at(-1)?.type).toBe('fallback');
    });
  });

  function useRecordingClock() {
    jest.useFakeTimers({
      doNotFake: [
        'Date',
        'nextTick',
        'setImmediate',
        'clearImmediate',
        'setInterval',
        'clearInterval',
      ],
    });
  }

  it('allows a pending final result past the recording limit', async () => {
    useRecordingClock();
    try {
      await ready();
      jest.advanceTimersByTime(15 * 60 * 1000 - 100);
      client.send(Buffer.alloc(3200, 8));
      client.send('{"type":"finish"}');
      await until(() => received[0].length === 3);
      jest.advanceTimersByTime(200);
      cloudEvent('result-generated', { begin_time: 0, text: '牛奶', sentence_end: true });
      cloudEvent('task-finished');
      await until(() => client.readyState === WebSocket.CLOSED);
      expect(events.slice(1)).toEqual([
        { type: 'transcript', segmentId: '0', text: '牛奶', final: true },
        { type: 'finished' },
      ]);
    } finally {
      jest.useRealTimers();
    }
  });

  it('keeps a silent stream open past the speech response deadline', async () => {
    timeouts.result = 60;
    await ready();
    client.send(Buffer.alloc(3200));
    await new Promise((resolve) => setTimeout(resolve, 160));
    expect(sockets).toHaveLength(1);
    client.send('{"type":"finish"}');
    await until(() => received[0].length === 3);
    cloudEvent('task-finished');
    await until(() => events.length === 2);
    expect(events[1].type).toBe('finished');
  });

  it('reports a single error if both models fail', async () => {
    await connect();
    cloudEvent('task-failed');
    await until(() => !!received[1]?.length);
    cloudEvent('task-failed');
    await until(() => client.readyState === WebSocket.CLOSED);
    expect(events.map((e) => e.type)).toEqual(['fallback', 'error']);
    expect(events.at(-1)).toEqual({
      type: 'error',
      message: '语音识别未启动，主备模型均返回任务失败。请重试',
    });
    expect(sockets).toHaveLength(2);
  });

  it('distinguishes startup failures without forwarding raw provider fields', async () => {
    timeouts.start = 150;
    await connect();
    sockets[0].send(
      JSON.stringify({
        header: { event: 'task-failed', error_code: 'InvalidParameter', error_message: 'secret' },
      }),
    );
    await until(() => client.readyState === WebSocket.CLOSED);
    expect(events.at(-1)).toEqual({
      type: 'error',
      message: '语音识别未启动，主模型参数错误，备用模型响应超时。请重试',
    });
  });

  it('rejects malformed PCM without consuming the backup', async () => {
    await ready();
    client.send(Buffer.from([1]));
    await until(() => client.readyState === WebSocket.CLOSED);
    expect(events.at(-1)?.type).toBe('error');
    expect(sockets).toHaveLength(1);
  });
});

async function until(condition: () => boolean): Promise<void> {
  const deadline = Date.now() + 2500;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error('Timed out waiting for streaming event');
    // WebSocket I/O continues on real time while the recording clock is simulated.
    await delay(5);
  }
}
