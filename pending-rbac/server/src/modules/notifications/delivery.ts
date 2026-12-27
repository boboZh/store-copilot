import { randomUUID } from 'node:crypto';
import type { NotificationLog, Scene } from '@prisma/client';
import type Redis from 'ioredis';
import { requestContext } from '../../common/context/request-context';
import { PrismaService } from '../../infra/prisma/prisma.service';
import { redisTimeoutMs } from '../../infra/redis/initial-connection';
import { shanghaiTime } from '../ai/ai-context';
import { StoreAccessService } from '../permissions/store-access.service';
import { covered } from '../sop/scope';
import { openStatuses } from '../transfers/transfer-inputs';
import { recipient, windowOpen } from './daily';

export const dispatch = 'FOOD_SAFETY_DISPATCH';
export const scheduled: Scene[] = ['VERIFY_PENDING', 'OVERDUE_ALERT'];
export function allowed(scene: Scene, now: Date) {
  return scene === dispatch || (scheduled.includes(scene) && windowOpen(now));
}

// The external adapter resolves the recipient inside its own tenant. No credentials,
// original text or images belong in Redis or in the notification log's error field.
export interface SubscriptionSender {
  appId: string;
  send(message: {
    tenantId: string;
    userId: string;
    scene: Scene;
    actionId: string;
  }): Promise<number>;
}

async function eligible(
  db: PrismaService,
  access: StoreAccessService,
  row: NotificationLog,
  now: Date,
) {
  if (row.bizType !== 'ACTION_ITEM') return false;
  const action = await db.actionItem.findFirst({
    where: { id: row.bizId, status: { in: openStatuses } },
    select: {
      storeId: true,
      creatorUserId: true,
      assigneeUserId: true,
      reviewerUserId: true,
      actionType: true,
      riskLevel: true,
      status: true,
      deadlineAt: true,
      sopSnapshot: true,
    },
  });
  if (!action) return false;
  const { userId } = row;
  const profile = await recipient(access, userId);
  const supervisor = profile.supervised.has(action.storeId);
  const manager = profile.bindings.some(
    (b) => b.storeId === action.storeId && b.roleCode === 'MANAGER',
  );
  if (action.sopSnapshot != null && !covered(action, profile.supervised)) return false;
  switch (row.scene) {
    case dispatch:
      return (
        manager &&
        action.riskLevel === 'FOOD_SAFETY_REDLINE' &&
        action.status === 'TODO' &&
        userId === action.assigneeUserId &&
        userId !== action.creatorUserId &&
        userId !== action.reviewerUserId
      );
    case 'VERIFY_PENDING': {
      if (
        !supervisor ||
        action.reviewerUserId !== userId ||
        action.actionType !== 'COMPLIANCE_FIX' ||
        action.status !== 'IN_PROGRESS_OR_VERIFY'
      )
        return false;
      const latest = await db.actionItemLog.findFirst({
        where: { actionItemId: row.bizId, logType: { in: ['SUBMIT_VERIFY', 'APPROVE', 'REJECT'] } },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        select: { logType: true, operatorUserId: true },
      });
      return latest?.logType === 'SUBMIT_VERIFY' && latest.operatorUserId !== userId;
    }
    case 'OVERDUE_ALERT':
      return (
        (manager || supervisor) &&
        [action.assigneeUserId, action.reviewerUserId].includes(userId) &&
        !!action.deadlineAt &&
        action.deadlineAt < now
      );
    default:
      return false;
  }
}

const dayOf = (now: Date) => new Date(shanghaiTime(now).slice(0, 10));
const pending = { channel: 'WECHAT_SUBSCRIBE', sendStatus: 'PENDING' } as const;
const uncertain = 'DELIVERY_UNKNOWN';
// Hold the slot through the Redis round trip and database commit. A successful
// call shortens it to a single interval measured from the actual send.
const reservationMs = redisTimeoutMs + 5000;

async function claim(
  db: PrismaService,
  access: StoreAccessService,
  id: string,
  now: Date,
  sender?: SubscriptionSender,
) {
  const where = { id, ...pending };
  const row = await db.notificationLog.findFirst({ where });
  if (!row || !allowed(row.scene, now)) return;
  const bizDate = dayOf(now);
  if (row.bizDate > bizDate) return;
  const skip = async (errorMsg: string) => {
    await db.notificationLog.updateMany({ where, data: { sendStatus: 'SKIPPED', errorMsg } });
  };
  if (!(await eligible(db, access, row, now))) return skip('INELIGIBLE');
  // Before S06 a manager dispatch could have only a WeChat outbox row.
  // Restore the original event once, without touching an existing read receipt.
  if (row.scene === dispatch) {
    const reference = {
      userId: row.userId,
      scene: row.scene,
      bizId: row.bizId,
      channel: 'IN_APP',
    } as const;
    const existing = await db.notificationLog.findFirst({ where: reference, select: { id: true } });
    if (!existing) {
      await db.notificationLog.createMany({
        skipDuplicates: true,
        data: [
          {
            ...reference,
            tenantId: row.tenantId,
            bizType: row.bizType,
            bizDate: row.bizDate,
            title: row.title,
            createdAt: row.createdAt,
            sendStatus: 'SENT',
            sentAt: now,
          },
        ],
      });
    }
  }
  if (!sender) return skip('NOT_CONFIGURED');
  if (+row.bizDate !== +bizDate) {
    const existing = await db.notificationLog.findFirst({
      where: {
        bizDate,
        userId: row.userId,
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
  const result = await db.notificationLog.updateMany({
    where,
    data: { bizDate, sendStatus: 'FAILED', errorMsg: uncertain },
  });
  return result.count === 1 ? { ...row, bizDate } : undefined;
}

export async function deliver(
  db: PrismaService,
  access: StoreAccessService,
  redis: Redis,
  id: string,
  qps: number,
  sender?: SubscriptionSender,
  clock = () => new Date(),
) {
  const claimCurrent = () =>
    db.$transaction(() => claim(db, access, id, clock(), sender), {
      isolationLevel: 'RepeatableRead',
    });
  if (!sender) {
    await claimCurrent();
    return;
  }

  // Open the eligibility snapshot only after any wait for the shared slot.
  // Throttling and Redis failures leave the durable event pending.
  const interval = Math.ceil(1000 / qps);
  const key = 'wechat:rate:' + sender.appId;
  const owner = randomUUID();
  const start = performance.now();
  const slot = await redis.set(key, owner, 'PX', reservationMs + interval, 'NX');
  if (!slot) return interval;
  const row = await claimCurrent();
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
  let code: number;
  try {
    const receipt = sender.send({
      tenantId: requestContext.requireTenant(),
      userId: row.userId,
      scene: row.scene,
      actionId: row.bizId,
    });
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
    code = await receipt;
  } catch {
    // Unknown outcome. Retain the durable failure and the independent in-app row.
    return;
  }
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
