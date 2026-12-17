import { randomUUID, timingSafeEqual } from 'node:crypto';
import websocket from '@fastify/websocket';
import type { FastifyInstance } from 'fastify';
import WebSocket from 'ws';
import { z } from 'zod';

export interface VoicePocOptions {
  token: string;
  apiKey: string;
  upstreamUrl: string;
  vocabularyId?: string;
}

const upstreamEvent = z.object({
  header: z.object({ event: z.string() }),
  payload: z
    .object({
      output: z
        .object({
          sentence: z.object({
            begin_time: z.number(),
            text: z.string(),
            sentence_end: z.boolean(),
            heartbeat: z.boolean().optional(),
          }),
        })
        .optional(),
    })
    .optional(),
});

// 只在开发环境注册，不复用未验证的 tenant header 作为租户身份。
export async function registerVoicePoc(
  server: FastifyInstance,
  options: VoicePocOptions,
): Promise<void> {
  if (options.token.length < 24 || !options.apiKey) {
    throw new Error('Voice POC requires a token (>=24 characters) and DASHSCOPE_API_KEY');
  }
  await server.register(websocket, { options: { maxPayload: 64 * 1024 } });
  let connections = 0;
  server.get(
    '/api/poc/voice',
    {
      websocket: true,
      preValidation: async (request, reply) => {
        const actual = Buffer.from(String(request.headers.authorization ?? ''));
        const expected = Buffer.from(`Bearer ${options.token}`);
        if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
          return reply.code(401).send({ message: 'POC token required' });
        }
        if (connections >= 4) return reply.code(503).send({ message: 'POC session limit' });
      },
    },
    (client) => {
      connections++;
      const taskId = randomUUID();
      let state: 'starting' | 'ready' | 'finishing' | 'closed' = 'starting';
      const upstream = new WebSocket(options.upstreamUrl, {
        headers: { Authorization: `Bearer ${options.apiKey}` },
        maxPayload: 1024 * 1024,
        handshakeTimeout: 10000,
      });
      let timer: ReturnType<typeof setTimeout>;
      const send = (value: object) => {
        if (client.readyState === WebSocket.OPEN) client.send(JSON.stringify(value));
      };
      const dispose = () => {
        if (state === 'closed') return;
        state = 'closed';
        connections--;
        clearTimeout(timer);
        upstream?.terminate();
        client.close();
      };
      const fail = (message: string) => {
        if (state === 'closed') return;
        send({ type: 'error', message });
        dispose();
      };
      const deadline = (ms: number) => {
        clearTimeout(timer);
        timer = setTimeout(() => fail('识别超时，请保留文字后重试'), ms);
      };
      deadline(15000);
      client.on('close', dispose);
      client.on('error', dispose);
      client.on('message', (data, binary) => {
        if (!upstream || upstream.readyState !== WebSocket.OPEN) return fail('ASR 尚未就绪');
        if (binary) {
          const frame = Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data as Uint8Array);
          if (state !== 'ready' || frame.length === 0 || frame.length % 2 !== 0) {
            return fail('无效的 PCM 帧或会话状态');
          }
          if (upstream.bufferedAmount > 32000 * 5) return fail('网络拥塞，请重试');
          upstream.send(frame, { binary: true }, (error) => {
            if (error) fail('音频转发失败');
          });
          return;
        }
        if (data.toString() !== '{"type":"finish"}' || state !== 'ready') {
          return fail('无效的结束指令');
        }
        state = 'finishing';
        deadline(15000);
        upstream.send(
          JSON.stringify({
            header: { action: 'finish-task', task_id: taskId, streaming: 'duplex' },
            payload: { input: {} },
          }),
        );
      });
      upstream.on('open', () => {
        if (state === 'closed') return;
        upstream?.send(
          JSON.stringify({
            header: { action: 'run-task', task_id: taskId, streaming: 'duplex' },
            payload: {
              task_group: 'audio',
              task: 'asr',
              function: 'recognition',
              model: 'paraformer-realtime-v2',
              parameters: {
                format: 'pcm',
                sample_rate: 16000,
                ...(options.vocabularyId ? { vocabulary_id: options.vocabularyId } : {}),
              },
              input: {},
            },
          }),
        );
      });
      upstream.on('message', (raw) => {
        try {
          const event = upstreamEvent.parse(JSON.parse(raw.toString()));
          switch (event.header.event) {
            case 'task-started':
              if (state !== 'starting') return fail('ASR 状态异常');
              state = 'ready';
              // POC 资源上限为 15 分钟，无 55 秒切段。
              deadline(15 * 60 * 1000);
              send({ type: 'ready' });
              break;
            case 'result-generated': {
              const sentence = event.payload?.output?.sentence;
              if (sentence && !sentence.heartbeat) {
                send({
                  type: 'transcript',
                  segmentId: String(sentence.begin_time),
                  text: sentence.text,
                  final: sentence.sentence_end,
                });
              }
              break;
            }
            case 'task-finished':
              send({ type: 'finished' });
              dispose();
              break;
            case 'task-failed':
              fail('云端识别失败，请检查服务端配置');
              break;
          }
        } catch {
          fail('云端响应格式异常');
        }
      });
      upstream.on('error', () => fail('云端连接失败'));
      upstream.on('close', () => {
        if (state !== 'closed') fail('云端连接提前关闭');
      });
    },
  );
}
