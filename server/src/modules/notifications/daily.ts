import { beginJob } from '../permissions/jobs-v2';
import type { ConfigService } from '@nestjs/config';
import { eventOrigins, withFreshConsent } from './scenes';
import { randomUUID } from 'node:crypto';
import { Prisma } from '@prisma/client';
import type Redis from 'ioredis';
import { requestContext } from '../../common/context/request-context';
import { PrismaService } from '../../infra/prisma/prisma.service';
import { shanghaiTime } from '../../common/time/shanghai';
import { openStatuses } from '../transfers/transfer-inputs';
import { eligible, due } from './access';

export function windowOpen(now: Date) {
  const time = shanghaiTime(now).slice(11, 16);
  return time >= '09:00' && time < '09:30';
}

export async function eachTenant(db: PrismaService, work: () => Promise<void>) {
  let after: string | undefined;
  let failed = false;
  for (;;) {
    const tenants = await db.aiWatchdogTenants(after);
    for (const { tenantId } of tenants) {
      try {
        await requestContext.runForTenant(tenantId, work);
      } catch {
        failed = true;
      }
      after = tenantId;
    }
    if (tenants.length < 100) break;
  }
  if (failed) throw new Error('部分租户通知处理失败');
}

export async function page(
  db: PrismaService,
  now: Date,
  after?: string,
  config?: ConfigService,
  prepare = false,
) {
  const day = shanghaiTime(now).slice(0, 10);
  const tomorrow = Date.parse(day + 'T00:00:00+08:00') + 86400000;
  const rows = await db.actionItem.findMany({
    where: {
      status: { in: openStatuses },
      deadlineAt: { lt: new Date(tomorrow + 86400000) },
      id: after ? { gt: after } : undefined,
    },
    orderBy: { id: 'asc' },
    take: 50,
  });
  const data: Prisma.NotificationLogCreateManyInput[] = [];
  const tenantId = requestContext.requireTenant();
  const candidates = [];
  for (const row of rows) {
    const scene = due(row, now);
    if (!scene) continue;
    const title =
      scene === 'OVERDUE_ALERT'
        ? '待办已超期，请跟进'
        : scene === 'DUE_SOON'
          ? '待办将于明天截止'
          : row.actionType === 'ACTION_PLAN'
            ? '行动计划今天复盘'
            : '待办今天截止';
    for (const membershipId of new Set([row.assigneeMembershipId, row.reviewerMembershipId])) {
      const execution = membershipId === row.assigneeMembershipId;
      candidates.push({
        tenantId,
        membershipId,
        accountId: execution ? row.assigneeAccountId : row.reviewerAccountId,
        nameSnapshot: execution ? row.assigneeNameSnapshot : row.reviewerNameSnapshot,
        bizId: row.id,
        bizType: 'ACTION_ITEM' as const,
        scene,
        title,
        bizDate: new Date(day),
      } as const);
    }
  }
  const visible = await eligible(db, candidates, now);
  for (const row of candidates)
    if (visible.has(row)) data.push({ ...row, channel: 'IN_APP', sendStatus: 'PENDING' });
  const overdue = candidates.filter((c) => c.scene === 'OVERDUE_ALERT');
  const receivable = await eligible(db, overdue, now, undefined, 'WECHAT_SUBSCRIBE');
  if (prepare) return;
  const recipients = overdue.filter((row) => receivable.has(row)).map((row) => row.membershipId);
  // Match the profile -> preference -> event order of the request and consent writers.
  if (config?.get('WECHAT_SEND_ENABLED') === true) await db.lockProfiles(recipients);
  const origin = await eventOrigins(db, config, 'OVERDUE_ALERT', recipients);
  for (const row of overdue)
    if (receivable.has(row))
      data.push({
        ...row,
        channel: 'WECHAT_SUBSCRIBE',
        sendStatus: 'PENDING',
        ...origin(row.membershipId),
      });
  if (data.length) await db.notificationLog.createMany({ data, skipDuplicates: true });
  return rows.length === 50 ? rows.at(-1)?.id : undefined;
}

export async function scanDaily(
  db: PrismaService,
  redis: Redis,
  clock = () => new Date(),
  config?: ConfigService,
) {
  const now = clock();
  if (!windowOpen(now)) return false;
  const day = shanghaiTime(now).slice(0, 10);
  const key = 'lock:daily_remind:' + day.replaceAll('-', '');
  const owner = randomUUID();
  if (!(await redis.set(key, owner, 'EX', 1800, 'NX'))) return false;
  try {
    await eachTenant(db, async () => {
      let after: string | undefined;
      do {
        after = await withFreshConsent(async () => {
          const stamp = clock();
          if (!windowOpen(stamp) || shanghaiTime(stamp).slice(0, 10) !== day)
            throw new Error('扫描窗口已结束');
          if (await beginJob(db, 'NOTIFY')) await page(db, stamp, after, config, true);
          return db.$transaction(
            async () => {
              await db.lockTenantAuthz('share');
              return page(db, stamp, after, config);
            },
            { isolationLevel: 'RepeatableRead', timeout: 20000 },
          );
        });
      } while (after);
    });
    return true;
  } catch (error) {
    // Allow a retry of partially committed sweeps. Never delete another worker's lease.
    await redis.eval(
      "if redis.call('GET',KEYS[1])==ARGV[1] then return redis.call('DEL',KEYS[1]) end return 0",
      1,
      key,
      owner,
    );
    throw error;
  }
}
