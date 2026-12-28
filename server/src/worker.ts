import type { SubscriptionSender } from './modules/notifications/delivery';
import { notificationWorker } from './modules/notifications/notification-worker';
import { Injectable, Module } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { NestFactory } from '@nestjs/core';
import { databaseConfig, redisConfig, validateEnv } from './config';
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

@Module({
  imports: [
    ConfigModule.forRoot({
      isGlobal: true,
      cache: true,
      expandVariables: true,
      envFilePath: ['.env.local', '.env'],
      validate: validateEnv,
      load: [databaseConfig, redisConfig],
    }),
  ],
  providers: [
    WorkerPrisma,
    WorkerRedis,
    { provide: PrismaService, useExisting: WorkerPrisma },
    { provide: RedisService, useExisting: WorkerRedis },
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
    MemberDirectory,
    ProfileService,
    VerifiedPeople,
    AiAccess,
    AiResultWriter,
  ],
})
class AiWorkerModule {}

// Start in a dedicated process with a transactional business writer. No HTTP controllers,
// fallback mock model, or result-only acknowledgements in the worker.
export async function startAiWorker(writer?: AiWriter) {
  if (writer !== undefined && typeof writer?.accept !== 'function')
    throw new Error('AI Worker 需要业务结果处理器');
  const app = await NestFactory.createApplicationContext(AiWorkerModule, { abortOnError: false });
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
      closing = Promise.all([worker?.close(!ready), watchdog?.stop()])
        .then(() => undefined)
        .finally(() => app.close());
    }
    return closing;
  }
  try {
    await app.get(WorkerPrisma).connect();
    await app.get(WorkerRedis).connect();
    const batches = app.get(AiBatchService);
    watchdog = app.get<AiWatchdog>(AiWatchdog);
    const handler = writer ?? app.get<AiResultWriter>(AiResultWriter);
    worker = createAiConsumer(app.get(ConfigService), async (job) => {
      await batches.run(job, handler);
    });
    process.once('SIGTERM', close);
    process.once('SIGINT', close);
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

export async function startNotificationWorker(sender?: SubscriptionSender) {
  const app = await NestFactory.createApplicationContext(AiWorkerModule, { abortOnError: false });
  try {
    await app.get(WorkerPrisma).connect();
    await app.get(WorkerRedis).connect();
    const worker = notificationWorker(
      app.get(ConfigService),
      app.get(WorkerPrisma),
      app.get(VerifiedPeople),
      sender,
    );
    let closing: Promise<void> | undefined;
    function close() {
      process.off('SIGINT', close);
      process.off('SIGTERM', close);
      closing ??= worker.close().finally(() => app.close());
      return closing;
    }
    process.once('SIGINT', close);
    process.once('SIGTERM', close);
    return { close };
  } catch (error) {
    await app.close();
    throw error;
  }
}
// Independent consumers. The notification scanner must not wait for AI readiness.
if (require.main === module) {
  const onlyNotifications = process.argv.includes('--notifications');
  const onlyAi = process.argv.includes('--ai');
  if (!onlyAi) void startNotificationWorker();
  if (!onlyNotifications) void startAiWorker();
}
