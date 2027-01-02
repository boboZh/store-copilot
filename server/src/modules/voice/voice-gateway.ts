import {
  HttpException,
  Injectable,
  Logger,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { requestContext } from '../../common/context/request-context';
import { BusinessException } from '../../common/exceptions/business.exception';
import { ErrorCode } from '../../common/exceptions/error-code.enum';
import { IamService } from '../auth/iam.service';
import { type Expected, RoleSessions } from '../auth/role-session';
import { expectedContext } from '../organization/organization-admin';
import { uuid } from '../organization/inputs';
import { denied } from '../permissions/authorization-errors';
import { currentPermissions } from '../permissions/candidate-source';
import { capabilities } from '../actions/action-access';
import { ReportWork } from '../memos/report-work';
import { PrismaService } from '../../infra/prisma/prisma.service';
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
  // 空词表允许使用原生识别，也允许未启用 ASR 的部署启动其他服务。
  const nativeOptions: AsrOptions | undefined =
    apiKey && major && backup
      ? { apiKey, upstreamUrl, major: { model: major }, backup: { model: backup } }
      : undefined;
  const tenants = new Map<string, AsrOptions>();
  for (const [tenant, ids] of Object.entries(entries)) {
    if (!nativeOptions) throw new Error('ASR API key and both models are required');
    if (tenant !== tenant.toLowerCase()) throw new Error('ASR tenant IDs must be lowercase');
    tenants.set(tenant, {
      ...nativeOptions,
      major: { ...nativeOptions.major, vocabularyId: ids.major },
      backup: { ...nativeOptions.backup, vocabularyId: ids.backup },
    });
  }
  return { tenants, nativeOptions };
}

const target = z
  .object({
    store: uuid,
    stream: z.enum(['A', 'B']),
    resource: uuid.optional(),
    operation: z.enum([
      'memo.create',
      'inspection.create',
      'action.plan.progress',
      'action.plan.review',
    ]),
  })
  .refine((v) =>
    v.stream === 'B'
      ? v.operation === 'inspection.create' && !v.resource
      : v.operation === 'memo.create'
        ? !v.resource
        : v.operation.startsWith('action.plan.') && !!v.resource,
  );
type Target = z.infer<typeof target>;

@Injectable()
export class VoiceAccess {
  constructor(
    private readonly iam: IamService,
    private readonly sessions: RoleSessions,
    private readonly db: PrismaService,
    private readonly work: ReportWork,
  ) {}
  async authorize(token: string, request: FastifyRequest, input: Target) {
    const id = await this.iam.authenticate(token);
    if (id.client_type !== 'WECHAT_MINI' || id.exp * 1000 <= Date.now())
      throw new UnauthorizedException();
    const actor = await this.sessions.subject(id, expectedContext(request));
    requestContext.setVerifiedSubject(actor);
    if (actor.platform) await actor.platform.enter(input.operation);
    await this.db.$transaction(
      async (tx) => {
        await this.work.store(tx, input.operation, input.store);
        if (
          input.operation === 'inspection.create' &&
          !(await tx.businessProfile.findFirst({
            where: { membershipId: actor.membershipId, accessStatus: 'ACTIVE', removedAt: null },
          }))
        )
          denied();
        if (input.resource) {
          const row = await tx.actionItem.findFirst({ where: { id: input.resource } });
          if (!row) throw new NotFoundException();
          if (row.storeId !== input.store || row.actionType !== 'ACTION_PLAN') denied();
          const allowed = capabilities(row, await currentPermissions(tx), false, new Date());
          if (!allowed.includes(input.operation)) denied('BUSINESS_CONDITION_DENIED');
        }
      },
      { isolationLevel: 'RepeatableRead' },
    );
    return {
      tenant: id.tenant_id,
      expiresAt: id.exp * 1000,
      context: { ref: actor.sessionRef, version: actor.contextVersion.toString() },
    };
  }
}

interface VoiceGateway {
  path: string;
  access: Pick<VoiceAccess, 'authorize'>;
  tenants: ReadonlyMap<string, AsrOptions>;
  nativeOptions: AsrOptions | undefined;
}

export async function registerVoiceGateway(server: FastifyInstance, gateway: VoiceGateway) {
  await ensureWebsocket(server);
  const logger = new Logger('VoiceGateway');
  // 只有在升级前完整通过认证和门店授权的请求才能构建云端会话。
  const sessions = new WeakMap<
    FastifyRequest['raw'],
    { options: AsrOptions; expiresAt: number; context: Expected; authorize: () => Promise<void> }
  >();
  // ws 直接生成 101，按原始请求匹配已授权的正式会话，跳过共用监听器的 POC。
  server.websocketServer.on('headers', (headers, raw) => {
    const session = sessions.get(raw);
    if (!session) return;
    headers.push(`X-Session-Ref: ${session.context.ref}`);
    headers.push(`X-Context-Version: ${session.context.version}`);
  });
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
          operation: request.headers['x-operation'],
          resource: request.headers['x-resource-id'],
        });
        if (!input.success)
          return reply
            .code(400)
            .send({ code: ErrorCode.BAD_REQUEST, message: '请选择有效门店和录入类型' });
        try {
          const check = () =>
            requestContext.run({ requestId: request.id }, () =>
              gateway.access.authorize(bearer[1], request, input.data),
            );
          const { tenant, expiresAt, context } = await check();
          if (expiresAt <= Date.now()) return deny();
          const options = gateway.tenants.get(tenant) ?? gateway.nativeOptions;
          if (!options) {
            logger.warn('语音握手失败，缺少 ASR 密钥或主备模型配置');
            return unavailable();
          }
          sessions.set(request.raw, {
            options,
            expiresAt,
            context,
            authorize: async () => {
              const fresh = await check();
              if (fresh.tenant !== tenant || fresh.expiresAt !== expiresAt) denied();
            },
          });
        } catch (error) {
          if (error instanceof HttpException) {
            if (error.getStatus() === 404)
              return reply.code(404).send({ code: ErrorCode.NOT_FOUND, message: '目标记录不存在' });
            if (error.getStatus() === 409) return reply.code(409).send(error.getResponse());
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
      const session = sessions.get(request.raw);
      if (!session) return client.close();
      sessions.delete(request.raw);
      serveVoice(client, session.options, {
        expiresAt: session.expiresAt,
        authorize: session.authorize,
      });
    },
  );
}
