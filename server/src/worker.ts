import { configureWorkerV2 } from './modules/permissions/jobs-v2';
import { V2ProfileService } from './modules/auth/v2-role-sessions';
import { RuntimeV2 } from './infra/base-platform/runtime-v2';
import type { SubscriptionSender } from './modules/notifications/delivery';
import { notificationWorker } from './modules/notifications/notification-worker';
import { Injectable, Module } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { NestFactory } from '@nestjs/core';
import { databaseConfig, redisConfig, validateWorkerEnv } from './config';
import { PrismaService } from './infra/prisma/prisma.service';
import { RedisService } from './infra/redis/redis.service';
import { AiContextService } from './modules/ai/ai-context';
import { AiBatchService, AiWriter } from './modules/ai/ai-batch';
import { AiWatchdog } from './modules/ai/ai-watchdog';
import { LlmRouterService } from './modules/ai/llm-router.service';
import { AiProcessor } from './modules/ai/ai-processor';
import { AiQueue, createAiConsumer } from './modules/ai/ai-queue';
import { TagsService } from './modules/tags/tags.service';
import { TagRelationsService } from './modules/tags/tag-relations.service';
import { InspectionWriter } from './modules/inspections/inspection-writer';
import { MemoWriter } from './modules/memos/memo-writer';
import { AiResultWriter } from './modules/ai/ai-writer';
import { AiAccess } from './modules/ai/ai-access';
import { AuthorizationService } from './modules/permissions/store-access.service';
import { ProtectedTransactions } from './modules/organization/write-transaction';
import { TagAdmin } from './modules/tags/tag-admin';
import { MemberDirectory } from './modules/members/member-directory';
import { ProfileService } from './modules/auth/profile.service';
import { VerifiedPeople } from './modules/permissions/verified-people';

// Nest cannot close a context whose init hook rejected. Defer only the worker's
// connections until we own the context, preserving each service's boot policy.
@Injectable()
class WorkerPrisma extends PrismaService {
  override onModuleInit() {
    return Promise.resolve();
  }

  connect() {
    return super.onModuleInit();
  }
}

@Injectable()
class WorkerRedis extends RedisService {
  override onModuleInit() {
    return Promise.resolve();
  }

  connect() {
    return super.onModuleInit();
  }
}

@Module({})
class WorkerModule {}

const aiProviders = [
  TagsService,
  TagRelationsService,
  MemoWriter,
  InspectionWriter,
  AiContextService,
  AiProcessor,
  AiQueue,
  LlmRouterService,
  AiBatchService,
  AiWatchdog,
  AuthorizationService,
  ProtectedTransactions,
  TagAdmin,
  AiAccess,
  AiResultWriter,
];

type Options = { only?: 'ai' | 'notifications'; writer?: AiWriter; sender?: SubscriptionSender };
export async function startWorkers({ only, writer, sender }: Options = {}) {
  if (writer !== undefined && typeof writer?.accept !== 'function')
    throw new Error('AI Worker 需要业务结果处理器');
  let isolated = false;
  let ai = false,
    notifications = false;
  const config = await ConfigModule.forRoot({
    isGlobal: true,
    cache: true,
    expandVariables: true,
    envFilePath: ['.env.worker.local', '.env.local', '.env'],
    validate(raw) {
      const env = validateWorkerEnv(raw);
      isolated = env.API_PREFIX === 'api/v2';
      if (
        isolated !==
          /^\/store_v2_[a-z0-9_]+$/.test(decodeURIComponent(new URL(env.DATABASE_URL).pathname)) ||
        isolated !== env.REDIS_KEY_PREFIX.startsWith('store_v2:')
      )
        throw new Error('后台数据库与版本不匹配');
      if (isolated && (env.NODE_ENV === 'production' || env.BASE_PLATFORM_MODE !== 'http'))
        throw new Error('V2 后台需要隔离环境');
      ai = only !== 'notifications' && env.ENABLE_AI_WORKER;
      notifications = only !== 'ai' && env.ENABLE_NOTIFICATION_WORKER;
      return env;
    },
    load: [databaseConfig, redisConfig],
  });
  if (!ai && !notifications) return { close: async () => {} };
  const app = await NestFactory.createApplicationContext(
    {
      module: WorkerModule,
      imports: [config],
      providers: [
        WorkerPrisma,
        WorkerRedis,
        { provide: PrismaService, useExisting: WorkerPrisma },
        { provide: RedisService, useExisting: WorkerRedis },
        MemberDirectory,
        ...(isolated
          ? [RuntimeV2, { provide: ProfileService, useClass: V2ProfileService }]
          : [ProfileService]),
        VerifiedPeople,
        ...(ai ? aiProviders : []),
      ],
    },
    { abortOnError: false },
  );
  let notifier: ReturnType<typeof notificationWorker> | undefined;
  let watchdog: AiWatchdog | undefined;

  let worker: ReturnType<typeof createAiConsumer> | undefined;
  let ready = false;
  let closing: Promise<void> | undefined;
  let stopWaiting: () => void;
  const stopped = new Promise<void>((resolve) => {
    stopWaiting = resolve;
  });
  function close() {
    if (!closing) {
      process.off('SIGTERM', close);
      process.off('SIGINT', close);
      // A reconnecting BullMQ client may never resolve waitUntilReady().
      stopWaiting();
      closing = Promise.allSettled([worker?.close(!ready), watchdog?.stop(), notifier?.close()])
        .then((results) => {
          for (const r of results) if (r.status === 'rejected') throw r.reason;
        })
        .finally(() => app.close());
    }
    return closing;
  }
  try {
    if (isolated)
      configureWorkerV2(
        app.get(WorkerPrisma),
        app.get(RuntimeV2),
        app.get(MemberDirectory),
        app.get(ConfigService),
      );
    await app.get(WorkerPrisma).connect();
    await app.get(WorkerRedis).connect();
    process.once('SIGTERM', close);
    process.once('SIGINT', close);
    if (notifications)
      notifier = notificationWorker(
        app.get(ConfigService),
        app.get(WorkerPrisma),
        app.get(VerifiedPeople),
        sender,
      );
    if (!ai) return { close };
    const batches = app.get(AiBatchService);
    watchdog = app.get<AiWatchdog>(AiWatchdog);
    const handler = writer ?? app.get<AiResultWriter>(AiResultWriter);
    worker = createAiConsumer(app.get(ConfigService), async (job) => {
      await batches.run(job, handler);
    });
    await Promise.race([worker.waitUntilReady(), stopped]);
    if (closing) {
      await closing;
    } else {
      ready = true;
      watchdog.start();
    }
    return { close };
  } catch (error) {
    await close();
    throw error;
  }
}

export function startAiWorker(writer?: AiWriter) {
  return startWorkers({ only: 'ai', writer });
}

export function startNotificationWorker(sender?: SubscriptionSender) {
  return startWorkers({ only: 'notifications', sender });
}

if (require.main === module) {
  const ai = process.argv.includes('--ai');
  const notifications = process.argv.includes('--notifications');
  if (ai && notifications) throw new Error('后台单队列参数不能同时指定');
  void startWorkers({ only: ai ? 'ai' : notifications ? 'notifications' : undefined });
}
