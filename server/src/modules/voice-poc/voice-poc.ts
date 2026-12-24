import { timingSafeEqual } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { ensureWebsocket, serveVoice } from '../voice/voice-session';
import type { AsrOptions } from '../voice/dashscope-stream';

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
  await ensureWebsocket(server);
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
      serveVoice(client, options, {
        recordingMs: 15 * 60 * 1000,
        onClose: () => {
          connections--;
        },
      });
    },
  );
}
