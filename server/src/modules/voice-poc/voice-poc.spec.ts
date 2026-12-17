import { once } from 'node:events';
import Fastify, { type FastifyInstance } from 'fastify';
import WebSocket, { WebSocketServer } from 'ws';
import { registerVoicePoc } from './voice-poc';

const token = 'test-voice-poc-token-at-least-24';

describe('Voice POC streaming proxy', () => {
  let app: FastifyInstance;
  let cloud: WebSocketServer;
  let cloudSocket: WebSocket | undefined;
  const received: (string | Buffer)[] = [];

  beforeEach(async () => {
    received.length = 0;
    cloud = new WebSocketServer({ port: 0, host: '127.0.0.1' });
    await once(cloud, 'listening');
    cloud.on('connection', (socket, request) => {
      cloudSocket = socket;
      expect(request.headers.authorization).toBe('Bearer test-api-key');
      socket.on('message', (data, binary) => {
        received.push(binary ? Buffer.from(data as Buffer) : data.toString());
      });
    });
    const address = cloud.address();
    if (typeof address === 'string' || address === null) throw new Error('Missing test port');
    app = Fastify();
    await registerVoicePoc(app, {
      token,
      apiKey: 'test-api-key',
      upstreamUrl: `ws://127.0.0.1:${address.port}`,
      vocabularyId: 'test-vocabulary',
    });
    await app.ready();
  });

  afterEach(async () => {
    cloudSocket?.terminate();
    cloudSocket = undefined;
    await app?.close();
    await new Promise<void>((resolve) => cloud.close(() => resolve()));
  });

  it('rejects an unauthenticated upgrade before calling the cloud', async () => {
    const response = await app.inject({ url: '/api/poc/voice' });
    expect(response.statusCode).toBe(401);
    expect(cloudSocket).toBeUndefined();
  });

  it('forwards PCM in order, maps revisions, then waits for final results', async () => {
    const client = await app.injectWS('/api/poc/voice', {
      headers: { authorization: `Bearer ${token}` },
    });
    const events: Record<string, unknown>[] = [];
    client.on('message', (data: Buffer) => events.push(JSON.parse(data.toString())));
    await until(() => received.length === 1);
    const run = JSON.parse(received[0] as string);
    expect(run.payload.parameters).toEqual({
      format: 'pcm',
      sample_rate: 16000,
      vocabulary_id: 'test-vocabulary',
    });
    cloudSocket!.send(JSON.stringify({ header: { event: 'task-started' } }));
    await until(() => events.length === 1);
    expect(events[0]).toEqual({ type: 'ready' });
    client.send(Buffer.from([1, 0, 2, 0]));
    client.send(Buffer.from([3, 0]));
    client.send('{"type":"finish"}');
    await until(() => received.length === 4);
    expect(received[1]).toEqual(Buffer.from([1, 0, 2, 0]));
    expect(received[2]).toEqual(Buffer.from([3, 0]));
    expect(JSON.parse(received[3] as string).header.action).toBe('finish-task');
    for (const [text, final] of [
      ['牛', false],
      ['牛奶', true],
    ] as const) {
      cloudSocket!.send(
        JSON.stringify({
          header: { event: 'result-generated' },
          payload: {
            output: {
              sentence: {
                begin_time: 0,
                text,
                sentence_end: final,
              },
            },
          },
        }),
      );
    }
    cloudSocket!.send(JSON.stringify({ header: { event: 'task-finished' } }));
    await until(() => events.length === 4);
    expect(events.slice(1)).toEqual([
      { type: 'transcript', segmentId: '0', text: '牛', final: false },
      { type: 'transcript', segmentId: '0', text: '牛奶', final: true },
      { type: 'finished' },
    ]);
    client.close();
  });

  it('reports cloud failure and closes both connections', async () => {
    const client = await app.injectWS('/api/poc/voice', {
      headers: { authorization: `Bearer ${token}` },
    });
    const events: Record<string, unknown>[] = [];
    client.on('message', (data: Buffer) => events.push(JSON.parse(data.toString())));
    await until(() => received.length === 1);
    cloudSocket!.send(JSON.stringify({ header: { event: 'task-failed' } }));
    await until(() => events.length === 1);
    expect(events[0].type).toBe('error');
    await until(() => cloudSocket!.readyState === WebSocket.CLOSED);
    client.close();
  });
});

async function until(condition: () => boolean): Promise<void> {
  const deadline = Date.now() + 2000;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error('Timed out waiting for streaming event');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}
