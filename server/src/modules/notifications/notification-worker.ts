import { Queue, Worker, DelayedError } from 'bullmq';
import { z } from 'zod';
import { requestContext } from '../../common/context/request-context';
import { uuid } from '../organization/inputs';
import {
  Candidate,
  dayOf,
  deliver,
  dispatch,
  scheduled,
  SubscriptionSender,
  reviewPage,
} from './delivery';
import { Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import Redis from 'ioredis';
import { PrismaService } from '../../infra/prisma/prisma.service';
import { redisTimeoutMs } from '../../infra/redis/initial-connection';
import { VerifiedPeople } from '../permissions/verified-people';
import { eachTenant, scanDaily, windowOpen } from './daily';

const candidateFields = { id: true, membershipId: true, accountId: true, scene: true } as const;

export async function processInbox(
  db: PrismaService,
  people: VerifiedPeople,
  clock = () => new Date(),
) {
  let after: string | undefined;
  const pending = { channel: 'IN_APP', sendStatus: 'PENDING' } as const;
  do {
    const rows: Candidate[] = await db.notificationLog.findMany({
      where: { ...pending, id: after ? { gt: after } : undefined },
      select: candidateFields,
      orderBy: { id: 'asc' },
      take: 100,
    });
    if (!rows.length) break;
    after = rows.length === 100 ? rows.at(-1)?.id : undefined;
    await reviewPage(db, people, rows, clock);
  } while (after);
}

export function notificationWorker(
  config: ConfigService,
  db: PrismaService,
  people: VerifiedPeople,
  sender?: SubscriptionSender,
  clock = () => new Date(),
) {
  if (sender && (sender.mode !== 'SIMULATION' || config.get('NODE_ENV') === 'production'))
    throw new Error('只允许在非生产环境注入模拟器');
  const simulation = sender ? simulationQueue(config, db, people, sender, clock) : undefined;
  const logger = new Logger('NotificationWorker');
  const redis = new Redis({
    host: config.get<string>('redis.host', '127.0.0.1'),
    port: config.get<number>('redis.port', 6379),
    db: config.get<number>('redis.db', 0),
    password: config.get<string>('redis.password'),
    keyPrefix: config.get<string>('redis.keyPrefix', 'store_copilot:'),
    connectTimeout: redisTimeoutMs,
    maxRetriesPerRequest: 1,
    commandTimeout: redisTimeoutMs,
  });
  redis.on('error', () => logger.warn('通知日锁暂不可用'));
  let scanning: Promise<void> | undefined, polling: Promise<void> | undefined;
  function tick() {
    if (!scanning && windowOpen(clock()))
      scanning = scanDaily(db, redis, clock)
        .then(() => undefined)
        .catch(() => logger.warn('每日扫描失败'))
        .finally(() => {
          scanning = undefined;
        });
    if (!polling)
      polling = eachTenant(db, () => processInbox(db, people, clock))
        .catch(() => logger.warn('站内提醒待复验'))
        .finally(() => {
          polling = undefined;
        });
  }
  const timer = setInterval(tick, 5000);
  tick();
  return {
    async close() {
      clearInterval(timer);
      await Promise.allSettled([scanning, polling, simulation?.close()]);
      redis.disconnect();
    },
  };
}

const envelope = z.object({ tenantId: uuid, id: uuid }).strict();
type Message = z.infer<typeof envelope>;
const queueName = 'notifications-simulation';
const key = (data: Message) => data.tenantId + '-' + data.id;

export async function enqueue(
  db: PrismaService,
  people: VerifiedPeople,
  sender: SubscriptionSender,
  queue: Pick<Queue<Message>, 'closing' | 'addBulk'>,
  clock: () => Date,
) {
  // BullMQ can only prioritize jobs it has received. Sweep every tenant's
  // immediate dispatches before starting any scheduled backlog.
  for (const urgent of [true, false]) {
    if (queue.closing || (!urgent && !windowOpen(clock()))) return;
    await eachTenant(db, async () => {
      let after: string | undefined;
      do {
        const now = clock();
        if (queue.closing || (!urgent && !windowOpen(now))) return;
        const rows: Candidate[] = await db.notificationLog.findMany({
          where: {
            channel: 'WECHAT_SUBSCRIBE',
            sendStatus: 'PENDING',
            scene: urgent ? dispatch : { in: scheduled },
            bizDate: { lte: dayOf(now) },
            id: after ? { gt: after } : undefined,
          },
          orderBy: { id: 'asc' },
          select: candidateFields,
          take: 100,
        });
        if (queue.closing || !rows.length) return;
        after = rows.length === 100 ? rows.at(-1)?.id : undefined;
        let ready: Candidate[];
        try {
          ready = await reviewPage(db, people, rows, clock, sender);
        } catch {
          Logger.warn('待发通知资格暂时无法复验', 'NotificationWorker');
          continue;
        }
        if (queue.closing) return;
        if (ready.length)
          await queue.addBulk(
            ready.map((row) => {
              const data = { tenantId: requestContext.requireTenant(), id: row.id };
              return {
                name: 'send',
                data,
                opts: {
                  jobId: key(data),
                  priority: urgent ? 1 : 2,
                  removeOnComplete: true,
                  removeOnFail: true,
                },
              };
            }),
          );
      } while (after);
    });
  }
}

function simulationQueue(
  config: ConfigService,
  db: PrismaService,
  people: VerifiedPeople,
  sender: SubscriptionSender,
  clock = () => new Date(),
) {
  const logger = new Logger('NotificationWorker');
  const qps = Number(config.get('WECHAT_SEND_QPS', 5));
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
          deliver(db, people, redis, data.data.id, qps, sender, clock),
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

  let polling: Promise<void> | undefined;
  let stopping = false;
  let queueReady = false;
  function poll() {
    if (stopping || !queueReady || polling) return;
    polling = enqueue(db, people, sender, queue, clock)
      .catch(warn)
      .finally(() => {
        polling = undefined;
      });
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
  const timer = setInterval(poll, 5000);
  return {
    async close() {
      stopping = true;
      clearInterval(timer);
      const results = await Promise.allSettled([queue.close(), worker.close(), polling]);
      redis.disconnect();
      for (const result of results) {
        if (result.status === 'rejected') throw result.reason;
      }
    },
  };
}
