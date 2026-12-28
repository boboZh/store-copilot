import {
  notificationConnection,
  notificationPublisher,
  publishBatch,
  type Message,
} from './notification-queue';
import { setTimeout as sleep } from 'node:timers/promises';
import { NotificationPublisher } from './notification-publish';
import { WechatRuntime } from './wechat-runtime';
import { WechatSender } from './wechat-send';
import { WechatDelivery } from './wechat-delivery';
import { checkConsent, expireReceipts } from './consent';
import { WechatIam } from './wechat-iam';
import { offerTurn, WechatSendScheduler } from './wechat-scheduler';
import { Queue, Worker, WaitingError, type Processor } from 'bullmq';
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
import Redis, { type RedisOptions } from 'ioredis';
import { PrismaService } from '../../infra/prisma/prisma.service';
import { connectIfIdle, redisTimeoutMs } from '../../infra/redis/initial-connection';
import { clearSocketTimeoutOnClose } from '../../infra/redis/socket-timeout';
import { VerifiedPeople } from '../permissions/verified-people';
import { eachTenant, scanDaily, windowOpen } from './daily';

const candidateFields = { id: true, membershipId: true, accountId: true, scene: true } as const;

// A command timeout alone leaves a silent socket connected. Reconnect without
// replaying expired rate-limit reservations or daily locks.
function lockClient(options: RedisOptions) {
  const client = new Redis({
    ...options,
    connectTimeout: redisTimeoutMs,
    commandTimeout: redisTimeoutMs,
    socketTimeout: redisTimeoutMs,
    enableOfflineQueue: false,
    autoResendUnfulfilledCommands: false,
    maxRetriesPerRequest: 0,
  });
  clearSocketTimeoutOnClose(client);
  return client;
}

export async function processInbox(
  db: PrismaService,
  people: VerifiedPeople,
  clock = () => new Date(),
  beforeVerify?: () => Promise<void>,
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
    await reviewPage(db, people, rows, clock, undefined, beforeVerify);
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
  const redis = lockClient({
    host: config.get<string>('redis.host', '127.0.0.1'),
    port: config.get<number>('redis.port', 6379),
    db: config.get<number>('redis.db', 0),
    password: config.get<string>('redis.password'),
    keyPrefix: config.get<string>('redis.keyPrefix', 'store_copilot:'),
    lazyConnect: true,
  });
  redis.on('error', () => logger.warn('通知日锁暂不可用'));
  let stopping = false;
  // Reserve C04 capacity for AI and never hold an SQL lock while waiting.
  const verifyInterval = Math.ceil(1000 / Number(config.get('NOTIFICATION_VERIFY_QPS', 1)));
  async function beforeVerify() {
    await connectIfIdle(redis);
    while (!stopping) {
      if (await redis.set('notifications:c04', '1', 'PX', verifyInterval, 'NX')) return;
      await sleep(verifyInterval);
    }
    throw new Error('通知已停止');
  }
  async function scan() {
    // Share the cold-start handshake with C04 before the first morning SET.
    await connectIfIdle(redis);
    if (!stopping) await scanDaily(db, redis, clock, sender ? undefined : config);
  }
  let scanning: Promise<void> | undefined, polling: Promise<void> | undefined;
  function tick() {
    if (!scanning && windowOpen(clock()))
      scanning = scan()
        .catch(() => logger.warn('每日扫描失败'))
        .finally(() => {
          scanning = undefined;
        });
    if (!polling)
      polling = eachTenant(db, async () => {
        if (!stopping) await processInbox(db, people, clock, beforeVerify);
      })
        .catch(() => logger.warn('站内提醒待复验'))
        .finally(() => {
          polling = undefined;
        });
  }
  const timer = setInterval(tick, 5000);
  tick();
  return {
    async close() {
      stopping = true;
      clearInterval(timer);
      await Promise.allSettled([scanning, polling, consumer.close()]);
      redis.disconnect();
    },
  };
}

const envelope = z.object({ tenantId: uuid, id: uuid }).strict();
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
  const target = {
    appId: config.get<string>('WECHAT_APP_ID', ''),
    clientId: config.get<string>('IAM_MINI_CLIENT_ID', ''),
  };
  const runtime = new WechatRuntime(target, new WechatIam(config, target));
  const refill = new NotificationPublisher(db, config, clock);
  const logger = new Logger('NotificationWorker');
  const qps = Number(config.get('WECHAT_SEND_QPS', 5));
  const keyPrefix = config.get<string>('redis.keyPrefix', 'store_copilot:');
  const connection = notificationConnection(config);
  const redis = lockClient({ ...connection, keyPrefix });
  const options = { prefix: keyPrefix + 'bull', connection };
  const delivery = new WechatDelivery(
    db,
    config,
    redis,
    runtime,
    new WechatSender(Number(config.get('WECHAT_SEND_TIMEOUT_MS', 5000))),
    clock,
  );
  // The lock client adds the deployment key prefix to every Redis key.
  const scheduler = new WechatSendScheduler(
    redis,
    sender?.appId ?? target.appId,
    'bull:' + queueName + ':',
    () => stopping,
  );
  // Consent has a short expiry and goes on BullMQ's ordinary wait list.
  // After each check, give the first prioritized send (dispatch before
  // scheduled) one turn at the front, even with a single consumer slot.
  async function offerSendTurn() {
    const pair = current;
    if (!pair || pair.publisher.status !== 'ready') return;
    const keys = pair.queue.keys;
    await pair.publisher.eval(
      offerTurn,
      6,
      keys.meta,
      keys.prioritized,
      keys.delayed,
      keys.wait,
      keys.marker,
      keys[''],
    );
  }
  // Only jobs already admitted by BullMQ can wait here. Serializing them
  // avoids repeatedly delaying the same burst of receipts in Redis.
  let checks = Promise.resolve();
  const processJob: Processor<Message> = async (job, token) => {
    const data = envelope.safeParse(job.data);
    const consent = !sender && job.name === 'consent';
    const prefix = sender || consent ? '' : 'send-';
    if (!data.success || (!consent && job.name !== 'send') || job.id !== prefix + key(data.data))
      throw new Error('无效消息');
    try {
      const { tenantId, id } = data.data;
      const result = await requestContext.runForTenant(tenantId, async () => {
        if (stopping) return;
        if (!consent) {
          if (!token) throw new Error('通知任务锁缺失');
          const turn = await scheduler.next(job, token);
          if (stopping) return;
          if (!turn) return 'requeue' as const;
          return sender
            ? deliver(db, people, redis, id, qps, sender, clock, turn)
            : delivery.deliver(id, turn);
        }
        const check = checks.then(async () => {
          if (stopping) return;
          try {
            await checkConsent(db, config, id, runtime, clock);
          } finally {
            await offerSendTurn().catch(warn);
          }
        });
        // Propagate failure to the owning job only.
        checks = check.catch(() => undefined);
        return check;
      });
      if (result === 'requeue') {
        // Return the same job to the ready pool. Never put a send on
        // its own cooldown clock, even after preemption or a token refresh.
        if (job.priority === 0 && job.opts.priority)
          await job.changePriority({ priority: job.opts.priority });
        await job.moveToWait(token);
        throw new WaitingError();
      }
    } catch (error) {
      if (error instanceof WaitingError) throw error;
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
    const publisher = notificationPublisher(connection);
    const queue = new Queue<Message>(queueName, { prefix: options.prefix, connection: publisher });
    const worker = new Worker<Message>(queueName, processJob, {
      ...options,
      autorun: false,
      concurrency: Number(config.get('NOTIFICATION_WORKER_CONCURRENCY', 2)),
    });
    queue.on('error', warn);
    worker.on('error', warn);
    worker.on('failed', () => logger.warn('通知处理失败'));
    worker.on('stalled', () => logger.warn('通知任务锁已过期'));
    worker.on('lockRenewalFailed', () => logger.warn('通知任务锁续期失败'));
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
      return publishBatch(queue, jobs, () => {
        if (active()) publisher.disconnect(true);
      });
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
    await refill.poll(addBulk, active);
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
      runtime.close();
      const results = await Promise.allSettled([closePair(), polling, cleaning]);
      redis.disconnect();
      for (const result of results) {
        if (result.status === 'rejected') throw result.reason;
      }
    },
  };
}
