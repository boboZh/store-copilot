import { Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Queue, Worker, DelayedError } from 'bullmq';
import Redis from 'ioredis';
import { z } from 'zod';
import { requestContext } from '../../common/context/request-context';
import { PrismaService } from '../../infra/prisma/prisma.service';
import { redisTimeoutMs } from '../../infra/redis/initial-connection';
import { uuid } from '../organization/inputs';
import { StoreAccessService } from '../permissions/store-access.service';
import { eachTenant, scanDaily, windowOpen } from './daily';
import { deliver, dispatch, scheduled, SubscriptionSender } from './delivery';

const envelope = z
  .object({ tenantId: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/), id: uuid })
  .strict();
type Message = z.infer<typeof envelope>;
const queueName = 'notifications';
const key = (data: Message) => data.tenantId + '-' + data.id;

async function enqueue(db: PrismaService, queue: Queue<Message>, clock: () => Date) {
  await eachTenant(db, async () => {
    let after: string | undefined;
    do {
      if (queue.closing) return;
      const rows: { id: string; scene: string }[] = await db.notificationLog.findMany({
        where: {
          channel: 'WECHAT_SUBSCRIBE',
          sendStatus: 'PENDING',
          scene: { in: windowOpen(clock()) ? [dispatch, ...scheduled] : [dispatch] },
          id: after ? { gt: after } : undefined,
        },
        orderBy: { id: 'asc' },
        select: { id: true, scene: true },
        take: 100,
      });
      if (queue.closing) return;
      if (rows.length)
        await queue.addBulk(
          rows.map((row) => {
            const data = { tenantId: requestContext.requireTenant(), id: row.id };
            return {
              name: 'send',
              data,
              opts: {
                jobId: key(data),
                priority: row.scene === dispatch ? 1 : 2,
                removeOnComplete: true,
                removeOnFail: true,
              },
            };
          }),
        );
      after = rows.length === 100 ? rows.at(-1)?.id : undefined;
    } while (after);
  });
}

export function notificationWorker(
  config: ConfigService,
  db: PrismaService,
  access: StoreAccessService,
  sender?: SubscriptionSender,
  clock = () => new Date(),
) {
  const logger = new Logger('NotificationWorker');
  const qps = config.get<number>('WECHAT_SEND_QPS', 5);
  const keyPrefix = config.get<string>('redis.keyPrefix', 'store_copilot:');
  const connection = {
    host: config.get<string>('redis.host', '127.0.0.1'),
    port: config.get<number>('redis.port', 6379),
    db: config.get<number>('redis.db', 0),
    password: config.get<string>('redis.password'),
    connectTimeout: redisTimeoutMs,
  };
  const redis = new Redis({
    ...connection,
    keyPrefix,
    maxRetriesPerRequest: 1,
    commandTimeout: redisTimeoutMs,
  });
  const options = { prefix: keyPrefix + 'bull', connection };
  const queue = new Queue<Message>(queueName, options);
  const worker = new Worker<Message>(
    queueName,
    async (job, token) => {
      const data = envelope.safeParse(job.data);
      if (!data.success || job.name !== 'send' || job.id !== key(data.data))
        throw new Error('无效消息');
      try {
        const delay = await requestContext.runForTenant(data.data.tenantId, () =>
          deliver(db, access, redis, data.data.id, qps, sender, clock),
        );
        if (delay) {
          await job.moveToDelayed(Date.now() + delay, token);
          throw new DelayedError();
        }
      } catch (error) {
        if (error instanceof DelayedError) throw error;
        throw new Error('通知处理失败');
      }
    },
    { ...options, autorun: false, limiter: { max: 1, duration: Math.ceil(1000 / qps) } },
  );
  const warn = () => logger.warn('通知队列暂不可用，未发送事件保留在站内');
  redis.on('error', warn);
  queue.on('error', warn);
  worker.on('error', warn);
  worker.on('failed', () => logger.warn('通知处理失败'));
  let scanning: Promise<void> | undefined;
  let polling: Promise<void> | undefined;
  let stopping = false;
  let queueReady = false;
  function poll() {
    if (stopping || !queueReady || polling) return;
    polling = enqueue(db, queue, clock)
      .catch(warn)
      .finally(() => {
        polling = undefined;
      });
  }
  function tick() {
    if (!scanning && windowOpen(clock()))
      scanning = scanDaily(db, access, redis, clock)
        .then(() => undefined)
        .catch(() => logger.warn('每日扫描失败'))
        .finally(() => {
          scanning = undefined;
        });
    poll();
  }
  // Closing a reconnecting client may never settle its initial handshake.
  // Start polling and BullMQ's worker timers only once their own connections are ready.
  void queue
    .waitUntilReady()
    .then(() => {
      queueReady = true;
      poll();
    })
    .catch(warn);
  void worker
    .waitUntilReady()
    .then(() => {
      if (!stopping) return worker.run();
    })
    .catch(warn);
  const timer = setInterval(tick, 5000);
  tick();
  return {
    async close() {
      stopping = true;
      clearInterval(timer);
      const results = await Promise.allSettled([queue.close(), worker.close(), scanning, polling]);
      redis.disconnect();
      for (const result of results) {
        if (result.status === 'rejected') throw result.reason;
      }
    },
  };
}
