import { Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Job, Queue, Worker } from 'bullmq';
import { z } from 'zod';
import { requestContext } from '../../common/context/request-context';
import { redisTimeoutMs } from '../../infra/redis/initial-connection';
import { uuid } from '../organization/inputs';

const queueName = 'ai';
const operation = 'extract';
const envelope = z
  .object({
    tenantId: uuid,
    stream: z.enum(['A', 'B']),
    sourceId: uuid,
    retryCount: z.number().int().min(0).max(2147483647),
  })
  .strict();

export type AiJob = z.infer<typeof envelope>;
type Handler = (job: AiJob) => Promise<void>;

export function jobId(job: AiJob) {
  return [job.stream, job.tenantId, job.sourceId, job.retryCount].join('-');
}

function options(config: ConfigService) {
  // BullMQ manages its own keys and blocking connections. Never pass the IAM or prefixed cache client.
  return {
    prefix: config.get<string>('redis.keyPrefix', 'store_copilot:') + 'bull',
    connection: {
      host: config.get<string>('redis.host', '127.0.0.1'),
      port: config.get<number>('redis.port', 6379),
      db: config.get<number>('redis.db', 0),
      password: config.get<string>('redis.password'),
      connectTimeout: redisTimeoutMs,
    },
  };
}

@Injectable()
export class AiQueue implements OnModuleDestroy {
  private queue?: Queue<AiJob, void>;
  private initialized?: Promise<Queue<AiJob, void>>;
  private readonly logger = new Logger(AiQueue.name);

  constructor(private readonly config: ConfigService) {}

  // Publish only after commit. An unavailable broker is recovered from the pending row.
  async publish(stream: AiJob['stream'], sourceId: string, retryCount: number) {
    try {
      await this.enqueue(stream, sourceId, retryCount);
    } catch {
      this.logger.warn('AI 任务投递未确认，等待巡检');
    }
  }

  async enqueue(stream: AiJob['stream'], sourceId: string, retryCount: number) {
    const data = envelope.parse({
      tenantId: requestContext.requireTenant(),
      stream,
      sourceId,
      retryCount,
    });
    const queue = await this.ready();
    const id = jobId(data);
    await queue.add(operation, data, {
      jobId: id,
      removeOnComplete: true,
      removeOnFail: true,
    });
    return id;
  }

  private async ready() {
    if (!this.initialized) {
      const { prefix, connection } = options(this.config);
      const queue = new Queue<AiJob, void>(queueName, {
        prefix,
        connection: {
          ...connection,
          enableOfflineQueue: false,
          maxRetriesPerRequest: 0,
          commandTimeout: redisTimeoutMs,
          autoResendUnfulfilledCommands: false,
        },
      });
      queue.on('error', () => this.logger.error('AI 任务队列连接异常'));
      this.queue = queue;
      // BullMQ caches its initialization promise, including a failed INFO.
      // A caller timeout alone must not retire a still-reconnecting queue.
      this.initialized = queue.waitUntilReady().then(
        () => queue,
        (error) => {
          if (this.queue === queue) {
            this.queue = undefined;
            this.initialized = undefined;
            void queue.close().catch(() => this.logger.warn('AI 队列关闭失败'));
          }
          throw error;
        },
      );
    }
    // Keep the API bounded even during the initial Redis handshake.
    let timeout: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([
        this.initialized,
        new Promise<never>((_, reject) => {
          timeout = setTimeout(() => reject(new Error('AI 任务队列连接超时')), redisTimeoutMs);
        }),
      ]);
    } finally {
      clearTimeout(timeout);
    }
  }

  async state(job: AiJob) {
    if (job.tenantId !== requestContext.requireTenant()) throw new Error('AI 任务租户不符');
    return (await this.ready()).getJobState(jobId(envelope.parse(job)));
  }

  async recover(job: AiJob, state: 'unknown' | 'failed' | 'completed') {
    if (job.tenantId !== requestContext.requireTenant()) throw new Error('AI 任务租户不符');
    // Retry a retained terminal job atomically. Never remove a replacement job
    // that may already have been claimed by a different worker.
    if (state !== 'unknown') {
      const existing = await (await this.ready()).getJob(jobId(envelope.parse(job)));
      if (existing) {
        await existing.retry(state);
        return;
      }
    }
    await this.enqueue(job.stream, job.sourceId, job.retryCount);
  }

  async onModuleDestroy() {
    await this.queue?.close();
  }
}

export async function consume(job: Pick<Job<unknown>, 'id' | 'name' | 'data'>, handler: Handler) {
  const parsed = envelope.safeParse(job.data);
  if (!parsed.success || job.name !== operation || job.id !== jobId(parsed.data))
    throw new Error('AI 任务信封无效');
  try {
    await requestContext.runForTenant(parsed.data.tenantId, () => handler(parsed.data));
  } catch {
    // BullMQ persists failure messages and stacks. Never forward raw prompts, model replies or ORM errors.
    throw new Error('AI 任务处理失败');
  }
}

export function createAiConsumer(config: ConfigService, handler: Handler) {
  const logger = new Logger('AiWorker');
  const worker = new Worker<unknown, void>(queueName, (job) => consume(job, handler), {
    ...options(config),
    concurrency: Number(config.get('AI_WORKER_CONCURRENCY', 3)),
    lockDuration: 30_000,
    lockRenewTime: 15_000,
    stalledInterval: 30_000,
    maxStalledCount: 1,
  });
  worker.on('error', () => logger.error('AI Worker 队列连接异常'));
  worker.on('failed', () => logger.error('AI 任务处理失败'));
  return worker;
}
