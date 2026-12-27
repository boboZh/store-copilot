import { HttpException } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { requestContext } from '../../common/context/request-context';
import { BusinessException } from '../../common/exceptions/business.exception';
import { ErrorCode } from '../../common/exceptions/error-code.enum';
import type { IamService } from '../auth/iam.service';
import type { StoreAccessService } from '../permissions/store-access.service';
import type { AsrOptions } from './dashscope-stream';
import { ensureWebsocket, serveVoice } from './voice-session';

const vocabulary = z.string().trim().min(1);
const dictionaries = z.record(
  z.string().uuid(),
  z
    .object({
      major: vocabulary,
      backup: vocabulary,
    })
    .strict(),
);

export function voiceConfig(config: ConfigService) {
  let entries: z.infer<typeof dictionaries>;
  try {
    entries = dictionaries.parse(JSON.parse(config.get<string>('ASR_TENANT_VOCABULARIES', '{}')));
  } catch {
    throw new Error('Invalid ASR_TENANT_VOCABULARIES');
  }
  const apiKey = config.get<string>('ASR_API_KEY', '');
  const upstreamUrl = config.getOrThrow<string>('DASHSCOPE_WS_URL');
  const major = config.get<string>('ASR_MODEL_MAJOR', '');
  const backup = config.get<string>('ASR_MODEL_FALLBACK', '');
  const tenants = new Map<string, AsrOptions>();
  const owners = new Map<string, string>();
  for (const [tenant, ids] of Object.entries(entries)) {
    if (!apiKey || !major || !backup) throw new Error('ASR API key and both models are required');
    if (tenant !== tenant.toLowerCase()) throw new Error('ASR tenant IDs must be lowercase');
    for (const id of [ids.major, ids.backup]) {
      if (owners.has(id) && owners.get(id) !== tenant)
        throw new Error('ASR vocabulary cannot be shared across tenants');
      owners.set(id, tenant);
    }
    tenants.set(tenant, {
      apiKey,
      upstreamUrl,
      major: { model: major, vocabularyId: ids.major },
      backup: { model: backup, vocabularyId: ids.backup },
    });
  }
  return { tenants };
}

interface VoiceGateway {
  path: string;
  iam: Pick<IamService, 'authenticate'>;
  access: Pick<StoreAccessService, 'requireStore'>;
  tenants: ReadonlyMap<string, AsrOptions>;
}

const target = z.object({ store: z.string().uuid(), stream: z.enum(['A', 'B']) });

export async function registerVoiceGateway(server: FastifyInstance, gateway: VoiceGateway) {
  await ensureWebsocket(server);
  // 只有在升级前完整通过认证和门店授权的请求才能构建云端会话。
  const sessions = new WeakMap<FastifyRequest, { options: AsrOptions; expiresAt: number }>();
  server.get(
    gateway.path,
    {
      websocket: true,
      preValidation: async (request, reply) => {
        reply.header('Cache-Control', 'no-store');
        const deny = () =>
          reply.code(401).send({ code: ErrorCode.UNAUTHORIZED, message: '登录凭证无效' });
        const forbid = () =>
          reply
            .code(403)
            .send({ code: ErrorCode.STORE_SCOPE_DENIED, message: '无该门店的操作权限' });
        const unavailable = () =>
          reply
            .code(503)
            .send({ code: ErrorCode.EXTERNAL_SERVICE_ERROR, message: '语音服务暂不可用' });
        const bearer = /^Bearer ([^\s]+)$/i.exec(request.headers.authorization ?? '');
        if (!bearer) return deny();
        const input = target.safeParse({
          store: request.headers['x-store-id'],
          stream: request.headers['x-workstream'],
        });
        if (!input.success)
          return reply
            .code(400)
            .send({ code: ErrorCode.BAD_REQUEST, message: '请选择有效门店和录入类型' });
        try {
          const identity = await gateway.iam.authenticate(bearer[1]);
          if (identity.client_type !== 'WECHAT_MINI') return deny();
          const { store, stream } = input.data;
          await requestContext.runForTenant(
            identity.tenant_id,
            () => gateway.access.requireStore(store, stream),
            identity.sub,
          );
          const expiresAt = identity.exp * 1000;
          if (expiresAt <= Date.now()) return deny();
          const options = gateway.tenants.get(identity.tenant_id);
          if (!options) return unavailable();
          sessions.set(request, { options, expiresAt });
        } catch (error) {
          if (error instanceof HttpException) {
            const details = (error.getResponse() as { details?: unknown }).details;
            if (details && [401, 403, 429].includes(error.getStatus())) {
              const code =
                error.getStatus() === 401
                  ? ErrorCode.UNAUTHORIZED
                  : error.getStatus() === 403
                    ? ErrorCode.FORBIDDEN
                    : ErrorCode.TOO_MANY_REQUESTS;
              return reply.code(error.getStatus()).send({ code, message: error.message, details });
            }
            if (error.getStatus() === 401) return deny();
            if (error.getStatus() === 403) return forbid();
            if (error instanceof BusinessException && error.getStatus() === 503) {
              return reply.code(503).send(error.getResponse());
            }
          }
          return unavailable();
        }
      },
    },
    (client, request) => {
      const session = sessions.get(request);
      if (!session) return client.close();
      sessions.delete(request);
      serveVoice(client, session.options, { expiresAt: session.expiresAt });
    },
  );
}
