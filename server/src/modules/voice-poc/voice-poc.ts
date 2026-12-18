import { timingSafeEqual } from 'node:crypto';
import websocket from '@fastify/websocket';
import type { FastifyInstance } from 'fastify';
import WebSocket from 'ws';
import { DashScopeStream, type AsrOptions } from '../voice/dashscope-stream';

export interface VoicePocOptions extends AsrOptions {
  token: string;
}

// 开发令牌和并发限制只属于入口，正式网关可按已验证的租户身份构造 AsrOptions。
export async function registerVoicePoc(
  server: FastifyInstance,
  options: VoicePocOptions,
): Promise<void> {
  if (options.token.trim().length < 24) throw new Error('Invalid VOICE_POC_TOKEN');
  if (
    !options.apiKey ||
    !options.major.model ||
    !options.backup.model ||
    !options.major.vocabularyId ||
    !options.backup.vocabularyId
  ) {
    throw new Error('ASR_API_KEY and both ASR models and vocabulary IDs are required');
  }
  await server.register(websocket, { options: { maxPayload: 64 * 1024 } });
  const expected = Buffer.from('Bearer ' + options.token);
  let connections = 0;
  server.get(
    '/api/poc/voice',
    {
      websocket: true,
      preValidation: async (request, reply) => {
        const actual = Buffer.from(String(request.headers.authorization ?? ''));
        if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
          return reply.code(401).send({ message: 'POC token required' });
        }
        if (connections >= 4) return reply.code(503).send({ message: 'POC session limit' });
      },
    },
    (client) => {
      connections++;
      let closed = false;
      const stream = new DashScopeStream(options, (event) => {
        if (client.readyState === WebSocket.OPEN) client.send(JSON.stringify(event));
        if (event.type === 'error' || event.type === 'finished') dispose();
      });
      const dispose = () => {
        if (closed) return;
        closed = true;
        connections--;
        clearTimeout(timer);
        stream.close();
        client.close();
      };
      const fail = (message: string) => {
        if (client.readyState === WebSocket.OPEN)
          client.send(JSON.stringify({ type: 'error', message }));
        dispose();
      };
      const timer = setTimeout(() => fail('已达单次录音时限，请继续追加录音'), 15 * 60 * 1000);
      client.on('close', dispose);
      client.on('error', dispose);
      client.on('message', (data, binary) => {
        if (closed) return;
        if (binary) {
          const frame = Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data as Uint8Array);
          return stream.push(frame);
        }
        try {
          if (JSON.parse(data.toString())?.type === 'finish') {
            clearTimeout(timer);
            return stream.finish();
          }
        } catch {
          // 仅接受 PCM 二进制帧和 JSON 结束指令。
        }
        fail('无效的结束指令');
      });
      stream.start();
    },
  );
}
