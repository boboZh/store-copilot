import { businessControllers, businessProviders } from './business.module';
import { AiModule } from './modules/ai/ai.module';
import { registerVoiceGateway, voiceConfig, VoiceAccess } from './modules/voice/voice-gateway';
import { PrismaModule } from './infra/prisma/prisma.module';
import { AuthorizationService } from './modules/permissions/store-access.service';
import { ProtectedTransactions } from './modules/organization/write-transaction';
import { TransferPeople, OpenWorkController } from './modules/transfers/transfer-people.service';
import type { IncomingMessage } from 'node:http';
import { BadRequestException, Module } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { NestFactory, APP_FILTER, RouterModule } from '@nestjs/core';
import { FastifyAdapter, NestFastifyApplication } from '@nestjs/platform-fastify';
import helmet from '@fastify/helmet';
import { requestContext, resolveRequestId } from './common/context/request-context';
import { appConfig, databaseConfig, redisConfig, validateEnv } from './config';
import { RedisModule } from './infra/redis/redis.module';
import { RuntimeV2 } from './infra/base-platform/runtime-v2';
import { iamId, parseWire } from './infra/base-platform/wire';
import { IamCache } from './infra/base-platform/iam-cache';
import { BffClient } from './modules/auth/bff-client';
import { BffSession } from './modules/auth/bff-session';
import { TenantSwitchService } from './modules/auth/tenant-switch.service';
import { BffController, BrowserGuard, v2Requests } from './modules/auth/bff.controller';
import { IamService } from './modules/auth/iam.service';
import { RoleSessions } from './modules/auth/role-session';
import { V2SessionStore } from './modules/auth/v2-session-store';
import { V2ProfileService, V2RoleSessions } from './modules/auth/v2-role-sessions';
import {
  LossAlertsController,
  V2Guard,
  V2Errors,
  V2MeController,
} from './modules/auth/v2-me.controller';
import { WebIdentity } from './modules/organization/organization-admin';
import { MemberDirectory } from './modules/members/member-directory';
import { V2AuthorizationService } from './modules/permissions/authorization-v2';

// 隔离入口仅注册已切换的控制器。旧授权服务、维护接口和 worker 不在该容器内。
export function isolatedEnv(raw: Record<string, unknown>) {
  const env = validateEnv(raw);
  if (
    env.NODE_ENV === 'production' ||
    env.API_PREFIX !== 'api/v2' ||
    env.BASE_PLATFORM_MODE !== 'http' ||
    !/^\/store_v2_[a-z0-9_]+$/.test(new URL(env.DATABASE_URL).pathname) ||
    !env.REDIS_KEY_PREFIX.startsWith('store_v2:') ||
    env.BFF_ME_URL ||
    !env.IAM_PRODUCT_CODE ||
    !env.IAM_MEMBERS_CERT ||
    !env.IAM_MEMBERS_KEY ||
    !env.IAM_MEMBERS_URL ||
    !env.IAM_ISSUER ||
    !env.IAM_JWKS_URL ||
    !env.BFF_CLIENT_ID ||
    !env.IAM_MINI_CLIENT_ID ||
    env.BFF_CLIENT_ID === env.IAM_MINI_CLIENT_ID
  )
    throw new Error('V2 需要独立联调环境及完整 IAM 登记');
  return { ...env, IAM_PRODUCT_ID: iamId.parse(raw.IAM_PRODUCT_ID) };
}
@Module({
  imports: [RedisModule, PrismaModule],
  controllers: [OpenWorkController, BffController, V2MeController, LossAlertsController],
  providers: [
    AuthorizationService,
    ProtectedTransactions,
    TransferPeople,
    RuntimeV2,
    IamCache,
    IamService,
    MemberDirectory,
    V2SessionStore,
    V2ProfileService,
    V2AuthorizationService,
    V2RoleSessions,
    { provide: RoleSessions, useExisting: V2RoleSessions },
    BffClient,
    BffSession,
    BrowserGuard,
    TenantSwitchService,
    WebIdentity,
    V2Guard,
    { provide: APP_FILTER, useClass: V2Errors },
  ],
  exports: [
    WebIdentity,
    RoleSessions,
    IamService,
    V2ProfileService,
    MemberDirectory,
    AuthorizationService,
    ProtectedTransactions,
    TransferPeople,
    RuntimeV2,
  ],
})
export class V2Module {}
@Module({
  imports: [V2Module, AiModule],
  controllers: businessControllers,
  providers: businessProviders,
  exports: [VoiceAccess],
})
class BusinessModule {}
@Module({
  imports: [
    V2Module,
    BusinessModule,
    RouterModule.register([
      { path: 'api/v2', module: V2Module },
      { path: 'api/v1', module: BusinessModule },
    ]),
  ],
})
export class IsolatedRoutes {}

export function adapterV2() {
  const adapter = new FastifyAdapter({
    genReqId: (req: IncomingMessage) => resolveRequestId(req.headers['x-request-id']),
  });
  const fastify = adapter.getInstance();
  fastify.removeContentTypeParser('application/json');
  fastify.addContentTypeParser('application/json', { parseAs: 'buffer' }, (_, body, done) => {
    try {
      done(null, parseWire(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.from(body))));
    } catch {
      done(new BadRequestException());
    }
  });
  fastify.addHook('onRequest', (req, res, done) => {
    res.header('X-Request-Id', req.id).header('Cache-Control', 'no-store');
    v2Requests.add(req);
    requestContext.run({ requestId: req.id }, done);
  });
  return adapter;
}
async function start() {
  @Module({
    imports: [
      ConfigModule.forRoot({
        isGlobal: true,
        ignoreEnvFile: true,
        validate: isolatedEnv,
        load: [appConfig, databaseConfig, redisConfig],
      }),
      IsolatedRoutes,
    ],
  })
  class IsolatedApp {}
  const app = await NestFactory.create<NestFastifyApplication>(IsolatedApp, adapterV2(), {
    bodyParser: false,
  });

  app.enableShutdownHooks();
  await app.register(helmet);
  const config = app.get(ConfigService);
  await registerVoiceGateway(app.getHttpAdapter().getInstance(), {
    path: '/api/v1/voice/stream',
    access: app.get(VoiceAccess),
    ...voiceConfig(config),
  });
  await app.listen(config.getOrThrow<number>('APP_PORT'), '127.0.0.1');
}
if (require.main === module) void start();
