import { randomUUID } from 'node:crypto';
import type { NotificationLog, Scene, Prisma } from '@prisma/client';
import type Redis from 'ioredis';
import { requestContext } from '../../common/context/request-context';
import { PrismaService } from '../../infra/prisma/prisma.service';
import { redisTimeoutMs } from '../../infra/redis/initial-connection';
import { shanghaiTime } from '../../common/time/shanghai';
import { UnknownMemberships } from '../members/member-directory';
import { VerifiedPeople, receiving } from '../permissions/verified-people';
import { eligible } from './access';
import { windowOpen } from './daily';

export const dispatch = 'FOOD_SAFETY_DISPATCH';
export const scheduled: Scene[] = ['VERIFY_PENDING', 'OVERDUE_ALERT'];
export function allowed(scene: Scene, now: Date) {
  return scene === dispatch || (scheduled.includes(scene) && windowOpen(now));
}

export type Message = { tenantId: string; membershipId: string; scene: Scene; actionId: string };
export type Outcome =
  { kind: 'NOT_CALLED' } | { kind: 'RECEIPT'; code: number } | { kind: 'UNKNOWN' };
export interface SubscriptionSender {
  readonly mode: 'SIMULATION';
  readonly appId: string;
  subscribed(message: Message): boolean;
  send(message: Message): Promise<Outcome>;
}

function message(row: NotificationLog): Message {
  return {
    tenantId: requestContext.requireTenant(),
    membershipId: row.membershipId,
    scene: row.scene,
    actionId: row.bizId,
  };
}

export const dayOf = (now: Date) => new Date(shanghaiTime(now).slice(0, 10));
const pending = { channel: 'WECHAT_SUBSCRIBE', sendStatus: 'PENDING' } as const;
const uncertain = 'DELIVERY_UNKNOWN';
// Hold the slot through the Redis round trip and database commit. A successful
// call shortens it to a single interval measured from the actual send.
const reservationMs = redisTimeoutMs + 5000;

export type Candidate = Pick<NotificationLog, 'id' | 'membershipId' | 'accountId' | 'scene'>;

// Each notification is independent. Retry the known subset once, keeping the
// ordinary all-or-nothing checks for malformed responses and upstream failures.
async function checkRecipients(db: PrismaService, people: VerifiedPeople, rows: Candidate[]) {
  const ids = [...new Set(rows.map((row) => row.membershipId))];
  let profiles = await db.businessProfile.findMany({ where: { membershipId: { in: ids } } });
  for (let attempt = 0; attempt < 2 && profiles.length; attempt++) {
    try {
      return await people.check(profiles);
    } catch (error) {
      if (!(error instanceof UnknownMemberships)) throw error;
      profiles = profiles.filter((p) => !error.includes(p.membershipId));
    }
  }
  // More relationships became unknown during the retry. Leave this page pending.
}

// Publish in-app events or return eligible subscriptions for the queue. Only
// the post-rate-limit review below may claim a subscription for sending.
export async function reviewPage(
  db: PrismaService,
  people: VerifiedPeople,
  rows: Candidate[],
  clock: () => Date,
  sender?: SubscriptionSender,
) {
  const check = await checkRecipients(db, people, rows);
  if (!check?.members.size) return [];
  const initial = new Map(rows.map((row) => [row.id, row]));
  const pendingPage: Prisma.NotificationLogWhereInput = sender
    ? { ...pending, OR: [{ deliverySource: null }, { deliverySource: 'SIMULATION' }] }
    : { channel: 'IN_APP', sendStatus: 'PENDING' };
  return db.$transaction(
    async (tx) => {
      await db.lockTenantAuthz('share');
      await db.lockProfiles([...check.members.keys()]);
      const current = await people.current(tx, check);
      const events = await tx.notificationLog.findMany({
        where: { ...pendingPage, id: { in: [...initial.keys()] } },
        orderBy: { id: 'asc' },
      });
      const now = clock();
      const day = dayOf(now);
      const confirmed = events.filter((event) => {
        const before = initial.get(event.id);
        return (
          before?.membershipId === event.membershipId &&
          before.accountId === event.accountId &&
          before.scene === event.scene &&
          current.get(event.membershipId)?.accountId === event.accountId &&
          (!sender || (allowed(event.scene, now) && event.bizDate <= day))
        );
      });
      const visible = await eligible(
        tx,
        confirmed,
        now,
        undefined,
        sender ? 'WECHAT_SUBSCRIBE' : 'IN_APP',
      );
      const ready: NotificationLog[] = [];
      const ineligible: string[] = [];
      const unsubscribed: string[] = [];
      for (const event of confirmed) {
        const profile = current.get(event.membershipId)!;
        const member = check.members.get(event.membershipId)!;
        if (!receiving(profile, member) || !visible.has(event)) ineligible.push(event.id);
        else if (sender && !sender.subscribed(message(event))) unsubscribed.push(event.id);
        else ready.push(event);
      }
      for (const [ids, errorMsg] of [
        [ineligible, 'INELIGIBLE'],
        [unsubscribed, 'NOT_SUBSCRIBED'],
      ] as const) {
        if (ids.length)
          await tx.notificationLog.updateMany({
            where: { ...pendingPage, id: { in: ids } },
            data: { sendStatus: 'SKIPPED', errorMsg },
          });
      }
      if (!sender && ready.length)
        await tx.notificationLog.updateMany({
          where: { ...pendingPage, id: { in: ready.map((row) => row.id) } },
          data: { sendStatus: 'SENT', sentAt: now },
        });
      return ready;
    },
    { isolationLevel: 'RepeatableRead', timeout: 20000 },
  );
}

// The scan and the post-rate-limit claim each perform a fresh membership read.
// No IAM or provider I/O is allowed while holding the tenant and profile locks.
export async function review(
  db: PrismaService,
  people: VerifiedPeople,
  id: string,
  sender: SubscriptionSender,
  clock: () => Date,
  claim = false,
) {
  const where = {
    id,
    ...pending,
    OR: [{ deliverySource: null }, { deliverySource: 'SIMULATION' }],
  };
  const initial = await db.notificationLog.findFirst({ where });
  const start = clock();
  if (!initial || !allowed(initial.scene, start) || initial.bizDate > dayOf(start)) return;
  const profile = await db.businessProfile.findFirstOrThrow({
    where: { membershipId: initial.membershipId, accountId: initial.accountId },
  });
  const check = await people.check([profile]);
  return db.$transaction(
    async (tx) => {
      await db.lockTenantAuthz('share');
      await db.lockProfiles([initial.membershipId]);
      const current = await people.current(tx, check);
      const row = await tx.notificationLog.findFirst({ where });
      const now = clock();
      if (
        !row ||
        row.membershipId !== initial.membershipId ||
        row.accountId !== initial.accountId ||
        !allowed(row.scene, now) ||
        row.bizDate > dayOf(now)
      )
        return;
      const bizDate = dayOf(now);
      const skip = async (errorMsg: string) => {
        await tx.notificationLog.updateMany({ where, data: { sendStatus: 'SKIPPED', errorMsg } });
        return undefined;
      };
      const member = check.members.get(row.membershipId);
      const local = current.get(row.membershipId);
      if (!member || !local) return;
      if (
        !receiving(local, member) ||
        !(await eligible(tx, [row], now, undefined, 'WECHAT_SUBSCRIBE')).has(row)
      )
        return skip('INELIGIBLE');
      if (!sender.subscribed(message(row))) return skip('NOT_SUBSCRIBED');
      if (!claim) return row;
      if (+row.bizDate !== +bizDate) {
        const existing = await tx.notificationLog.findFirst({
          where: {
            bizDate,
            membershipId: row.membershipId,
            scene: row.scene,
            bizId: row.bizId,
            channel: row.channel,
          },
        });
        // Today's canonical event, even if still pending, owns the only send.
        if (existing) return skip('DUPLICATE');
      }
      // Commit a fail-closed receipt before calling the provider. A crashed process
      // cannot safely repeat a request whose result is unknown.
      const result = await tx.notificationLog.updateMany({
        where,
        data: { bizDate, sendStatus: 'FAILED', errorMsg: uncertain },
      });
      return result.count === 1 ? { ...row, bizDate } : undefined;
    },
    { isolationLevel: 'RepeatableRead' },
  );
}

export async function deliver(
  db: PrismaService,
  people: VerifiedPeople,
  redis: Redis,
  id: string,
  qps: number,
  sender: SubscriptionSender,
  clock = () => new Date(),
) {
  if (
    sender.mode !== 'SIMULATION' ||
    !sender.appId.trim() ||
    !Number.isInteger(qps) ||
    qps < 1 ||
    qps > 20
  )
    throw new Error('无效模拟投递配置');
  // Open the eligibility snapshot only after any wait for the shared slot.
  // Throttling and Redis failures leave the durable event pending.
  const interval = Math.ceil(1000 / qps);
  const key = 'wechat:rate:' + sender.appId;
  const owner = randomUUID();
  const start = performance.now();
  const slot = await redis.set(key, owner, 'PX', reservationMs + interval, 'NX');
  if (!slot) return interval;
  const row = await review(db, people, id, sender, clock, true);
  if (!row) {
    await redis
      .eval(
        "if redis.call('GET',KEYS[1])==ARGV[1] then return redis.call('DEL',KEYS[1]) end return 0",
        1,
        key,
        owner,
      )
      .catch(() => undefined);
    return;
  }
  const where = { id, sendStatus: 'FAILED', errorMsg: uncertain } as const;
  const release = () =>
    db.notificationLog.updateMany({ where, data: { sendStatus: 'PENDING', errorMsg: null } });
  if (performance.now() - start >= reservationMs) {
    await release();
    return interval;
  }
  const now = clock();
  if (!allowed(row.scene, now) || +dayOf(now) !== +row.bizDate) {
    await release();
    return;
  }
  if (!sender.subscribed(message(row))) {
    await db.notificationLog.updateMany({
      where,
      data: { sendStatus: 'SKIPPED', errorMsg: 'NOT_SUBSCRIBED' },
    });
    return;
  }
  let outcome: Outcome;
  try {
    const receipt = sender.send(message(row));
    // If shortening the lease fails, the original TTL remains a safe fallback.
    void redis
      .eval(
        "if redis.call('GET',KEYS[1])==ARGV[1] then return redis.call('PEXPIRE',KEYS[1],ARGV[2]) end return 0",
        1,
        key,
        owner,
        interval,
      )
      .catch(() => undefined);
    outcome = await receipt;
  } catch {
    // Unknown outcome. Retain the durable failure and the independent in-app row.
    return;
  }
  if (outcome.kind === 'NOT_CALLED') {
    await release();
    return interval;
  }
  if (outcome.kind !== 'RECEIPT') return;
  const code = outcome.code;
  await db.notificationLog.updateMany({
    where,
    data:
      code === 0
        ? { sendStatus: 'SENT', sentAt: now, errorMsg: null }
        : {
            sendStatus: code === 43101 ? 'SKIPPED' : 'FAILED',
            errorMsg: Number.isSafeInteger(code) ? String(code) : 'INVALID_RECEIPT',
          },
  });
}
