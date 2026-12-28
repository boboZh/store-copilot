import { Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Queue } from 'bullmq';
import Redis from 'ioredis';
import { requestContext } from '../../common/context/request-context';
import { redisTimeoutMs } from '../../infra/redis/initial-connection';

export type Message = { tenantId: string; id: string };
export type Lane = 'consent' | 'dispatch' | 'scheduled';

export function notificationJob(tenantId: string, id: string, lane: Lane) {
  return {
    name: lane === 'consent' ? 'consent' : 'send',
    data: { tenantId, id },
    opts: {
      jobId: (lane === 'consent' ? '' : 'send-') + tenantId + '-' + id,
      priority: lane === 'consent' ? 0 : lane === 'dispatch' ? 1 : 3,
      removeOnComplete: true,
      removeOnFail: true,
    },
  };
}

export function notificationConnection(config: ConfigService) {
  return {
    host: config.get<string>('redis.host', '127.0.0.1'),
    port: config.get<number>('redis.port', 6379),
    db: config.get<number>('redis.db', 0),
    password: config.get<string>('redis.password'),
    connectTimeout: redisTimeoutMs,
  };
}

export function notificationPublisher(connection: ReturnType<typeof notificationConnection>) {
  return new Redis({
    ...connection,
    enableOfflineQueue: false,
    maxRetriesPerRequest: 0,
    commandTimeout: redisTimeoutMs,
    autoResendUnfulfilledCommands: false,
  });
}

// A pipeline may outlive commandTimeout. Bound the initial handshake too.
export async function publishBatch(
  queue: Queue<Message>,
  jobs: Parameters<Queue<Message>['addBulk']>[0],
  timeout: () => void,
) {
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      timeout();
      reject(new Error('通知入队超时'));
    }, redisTimeoutMs);
  });
  try {
    return await Promise.race([deadline, queue.addBulk(jobs)]);
  } finally {
    clearTimeout(timer);
  }
}

// The API only publishes committed IDs. The worker's periodic refill uses the
// same job IDs and remains the recovery path after a failed or ambiguous add.
@Injectable()
export class DispatchPublisher implements OnModuleDestroy {
  private current?: { queue: Queue<Message>; client: Redis };
  private readonly logger = new Logger(DispatchPublisher.name);
  constructor(private readonly config: ConfigService) {}

  private connect() {
    const client = notificationPublisher(notificationConnection(this.config));
    const warn = () => this.logger.warn('红线派单队列连接异常');
    client.on('error', warn);
    try {
      const queue = new Queue<Message>('notifications', {
        prefix: this.config.get<string>('redis.keyPrefix', 'store_copilot:') + 'bull',
        connection: client,
      });
      queue.on('error', warn);
      return { queue, client };
    } catch (error) {
      client.disconnect();
      throw error;
    }
  }

  async publish(ids: string[]) {
    if (!ids.length) return;
    let pair: typeof this.current;
    try {
      const tenantId = requestContext.requireTenant();
      const jobs = ids.map((id) => notificationJob(tenantId, id, 'dispatch'));
      pair = this.current ??= this.connect();
      await publishBatch(pair.queue, jobs, () => pair?.client.disconnect());
    } catch {
      this.logger.warn('红线派单入队未确认，等待后台补队');
      if (pair && pair === this.current) this.close();
    }
  }

  private close() {
    const pair = this.current;
    this.current = undefined;
    if (!pair) return;
    pair.client.disconnect();
    return pair.queue.close().catch(() => this.logger.warn('红线派单队列关闭失败'));
  }

  onModuleDestroy() {
    return this.close();
  }
}
