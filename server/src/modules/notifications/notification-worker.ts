import { checkConsent, dueReceipts, expireReceipts } from './consent';
import { WechatIam } from './wechat-iam';
import { Queue, Worker, DelayedError, type Processor } from 'bullmq';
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
  const consumer = notificationQueue(config, db, people, sender, clock);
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
      scanning = scanDaily(db, redis, clock, sender ? undefined : config)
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
      await Promise.allSettled([scanning, polling, consumer.close()]);
      redis.disconnect();
    },
  };
}

const envelope = z.object({ tenantId: uuid, id: uuid }).strict();
type Message = z.infer<typeof envelope>;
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
            OR: [{ deliverySource: null }, { deliverySource: 'SIMULATION' }],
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

function notificationQueue(
  config: ConfigService,
  db: PrismaService,
  people: VerifiedPeople,
  sender: SubscriptionSender | undefined,
  clock = () => new Date(),
) {
  const queueName = sender ? 'notifications-simulation' : 'notifications';
  const iam = new WechatIam(config, {
    appId: config.get<string>('WECHAT_APP_ID', ''),
    clientId: config.get<string>('IAM_MINI_CLIENT_ID', ''),
  });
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
  const processJob: Processor<Message> = async (job, token) => {
    const data = envelope.safeParse(job.data);
    if (!data.success || job.name !== (sender ? 'send' : 'consent') || job.id !== key(data.data))
      throw new Error('无效消息');
    try {
      if (!sender) {
        await requestContext.runForTenant(data.data.tenantId, () =>
          checkConsent(db, config, data.data.id, iam, clock),
        );
        return;
      }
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
  };
  const warn = () => logger.warn('通知队列暂不可用，未发送事件保留在站内');
  redis.on('error', warn);

  type Pair = { queue: Queue<Message>; worker: Worker<Message>; publisher: Redis; ready: boolean };
  let current: Pair | undefined;
  let closing: Promise<void> | undefined;
  let polling: Promise<void> | undefined;
  let cleaning: Promise<void> | undefined;
  let stopping = false;

  function closePair() {
    if (!current) return closing;
    const { queue, worker, publisher } = current;
    current = undefined;
    // This client is owned here, so closing BullMQ never needs a Redis QUIT reply.
    publisher.disconnect();
    closing = Promise.allSettled([queue.close(), worker.close()]).then((results) => {
      closing = undefined;
      for (const result of results) {
        if (result.status === 'rejected') throw result.reason;
      }
    });
    return closing;
  }

  function connect() {
    const publisher = new Redis({
      ...connection,
      enableOfflineQueue: false,
      maxRetriesPerRequest: 0,
      commandTimeout: redisTimeoutMs,
      autoResendUnfulfilledCommands: false,
    });
    const queue = new Queue<Message>(queueName, { prefix: options.prefix, connection: publisher });
    const worker = new Worker<Message>(queueName, processJob, {
      ...options,
      autorun: false,
      concurrency: Number(config.get('NOTIFICATION_WORKER_CONCURRENCY', 2)),
      limiter: sender ? { max: 1, duration: Math.ceil(1000 / qps) } : undefined,
    });
    queue.on('error', warn);
    worker.on('error', warn);
    worker.on('failed', () => logger.warn('通知处理失败'));
    const pair = { queue, worker, publisher, ready: false };
    current = pair;
    // BullMQ caches a rejected initialization. Retire both clients before the
    // next tick retries, but leave a pending handshake to Redis reconnects.
    void Promise.all([queue.waitUntilReady(), worker.waitUntilReady()])
      .then(() => {
        if (stopping || current !== pair) return;
        pair.ready = true;
        poll();
        return worker.run();
      })
      .catch(() => {
        if (stopping || current !== pair) return;
        warn();
        void closePair()?.catch(warn);
      });
  }

  async function publish(pair: Pair) {
    const { queue, publisher } = pair;
    const active = () => current === pair && publisher.status === 'ready';
    // A pipeline may outlive commandTimeout. Drop its socket on timeout and
    // let a later tick retry from the database using the same job IDs.
    const addBulk: Queue<Message>['addBulk'] = async (jobs) => {
      if (!active()) throw new Error('通知发布连接不可用');
      let timer: NodeJS.Timeout | undefined;
      const deadline = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          if (active()) publisher.disconnect(true);
          reject(new Error('通知入队超时'));
        }, redisTimeoutMs);
      });
      try {
        return await Promise.race([deadline, queue.addBulk(jobs)]);
      } finally {
        clearTimeout(timer);
      }
    };
    if (sender) {
      await enqueue(
        db,
        people,
        sender,
        {
          get closing() {
            return queue.closing;
          },
          addBulk,
        },
        clock,
      );
      return;
    }
    await eachTenant(db, async () => {
      if (!active()) return;
      const rows = await dueReceipts(db, config, clock());
      if (!rows.length) return;
      const tenantId = requestContext.requireTenant();
      await addBulk(
        rows.map(({ id }) => {
          const data = { tenantId, id };
          return {
            name: 'consent',
            data,
            opts: { jobId: key(data), removeOnComplete: true, removeOnFail: true },
          };
        }),
      );
    });
  }
  function poll() {
    if (stopping || polling || !current?.ready || current.publisher.status !== 'ready') return;
    polling = publish(current)
      .catch(warn)
      .finally(() => {
        polling = undefined;
      });
  }
  function tick() {
    if (stopping) return;
    if (!sender && !cleaning)
      cleaning = eachTenant(db, async () => {
        if (!stopping) await expireReceipts(db, clock());
      })
        .catch(() => logger.warn('过期订阅回执清理失败'))
        .finally(() => {
          cleaning = undefined;
        });
    if (!current && !closing) connect();
    poll();
  }
  const timer = setInterval(tick, 5000);
  tick();
  return {
    async close() {
      stopping = true;
      clearInterval(timer);
      const results = await Promise.allSettled([closePair(), polling, cleaning]);
      redis.disconnect();
      for (const result of results) {
        if (result.status === 'rejected') throw result.reason;
      }
    },
  };
}
