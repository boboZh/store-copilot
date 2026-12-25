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
import { notificationWorker } from './modules/notifications/notification-worker';
import { StoreAccessService } from './modules/permissions/store-access.service';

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
    StoreAccessService,
  ],
})
class AiWorkerModule {}

// Start in a dedicated process with a transactional business writer. No HTTP controllers,
// fallback mock model, or result-only acknowledgements in the worker.
export async function startAiWorker(writer?: AiWriter, withNotifications = false) {
  if (writer !== undefined && typeof writer?.accept !== 'function')
    throw new Error('AI Worker 需要业务结果处理器');
  const app = await NestFactory.createApplicationContext(AiWorkerModule, { abortOnError: false });
  let watchdog: AiWatchdog | undefined;
  let notifications: ReturnType<typeof notificationWorker> | undefined;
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
      closing = Promise.all([worker?.close(!ready), watchdog?.stop(), notifications?.close()])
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
    const handlers = { A: app.get(MemoWriter), B: app.get(InspectionWriter) };
    worker = createAiConsumer(app.get(ConfigService), async (job) => {
      await batches.run(job, writer ?? handlers[job.stream]);
    });
    process.once('SIGTERM', close);
    process.once('SIGINT', close);
    await Promise.race([worker.waitUntilReady(), stopped]);
    if (closing) {
      await closing;
    } else {
      ready = true;
      watchdog.start();
      if (withNotifications) {
        notifications = notificationWorker(
          app.get(ConfigService),
          app.get(PrismaService),
          app.get(StoreAccessService),
        );
      }
    }
    return { close };
  } catch (error) {
    await close();
    throw error;
  }
}

if (require.main === module) void startAiWorker(undefined, true);
