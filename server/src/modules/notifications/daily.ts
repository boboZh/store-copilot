import { randomUUID } from 'node:crypto';
import { ForbiddenException } from '@nestjs/common';
import { ActionItem, Prisma } from '@prisma/client';
import type Redis from 'ioredis';
import { requestContext } from '../../common/context/request-context';
import { PrismaService } from '../../infra/prisma/prisma.service';
import { shanghaiTime } from '../ai/ai-context';
import { StoreAccessService } from '../permissions/store-access.service';
import { covered, sourceStores } from '../sop/scope';
import { openStatuses } from '../transfers/transfer-inputs';
import { supervisorGrantsByStore } from '../transfers/transfer-people.service';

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

export async function recipient(access: StoreAccessService, userId: string) {
  return requestContext.runForTenant(
    requestContext.requireTenant(),
    () => access.forProfile(),
    userId,
  );
}

type DailyAction = Pick<
  ActionItem,
  'assigneeUserId' | 'reviewerUserId' | 'storeId' | 'sopSnapshot'
>;

async function pageRecipients(db: PrismaService, rows: DailyAction[]) {
  const users = new Set(rows.flatMap((row) => [row.assigneeUserId, row.reviewerUserId]));
  if (users.has('')) throw new ForbiddenException('缺少用户身份');
  const people = new Map(
    [...users].map((id) => [
      id,
      { stores: new Set<string>(), managed: new Set<string>(), supervised: new Set<string>() },
    ]),
  );
  if (!rows.length) return people;
  const storeIds = new Set(rows.map((row) => row.storeId));
  const bindings = await db.userStoreRole.findMany({
    where: {
      userId: { in: [...users] },
      status: 'ACTIVE',
      store: { status: 'ACTIVE', region: { status: 'ACTIVE' } },
      OR: [{ storeId: { in: [...storeIds] } }, { roleCode: 'SUPERVISOR' }],
    },
    select: { userId: true, storeId: true, roleCode: true },
  });
  // A supervisor appointment can be elsewhere and never grants its own store directly.
  const supervisors = new Set<string>();
  for (const { userId, storeId, roleCode } of bindings) {
    if (roleCode === 'SUPERVISOR') {
      supervisors.add(userId);
      continue;
    }
    const profile = people.get(userId)!;
    profile.stores.add(storeId);
    if (roleCode === 'MANAGER') profile.managed.add(storeId);
  }
  if (!supervisors.size) return people;

  for (const row of rows) {
    if (row.sopSnapshot == null) continue;
    try {
      for (const id of sourceStores(row)) storeIds.add(id);
    } catch (error) {
      // As before, covered() rejects malformed snapshots only after primary store access.
      if (!(error instanceof ForbiddenException)) throw error;
    }
  }
  const stores = await db.store.findMany({
    where: { id: { in: [...storeIds] }, status: 'ACTIVE', region: { status: 'ACTIVE' } },
    select: { id: true, region: { select: { path: true } } },
  });
  const paths = new Map(stores.map((store) => [store.id, store.region.path]));
  const grants = await supervisorGrantsByStore(db, paths);
  for (const [storeId, ids] of grants) {
    for (const userId of ids) {
      if (!supervisors.has(userId)) continue;
      const profile = people.get(userId)!;
      profile.stores.add(storeId);
      profile.supervised.add(storeId);
    }
  }
  return people;
}

async function page(db: PrismaService, now: Date, after?: string) {
  const day = shanghaiTime(now).slice(0, 10);
  const tomorrow = Date.parse(day + 'T00:00:00+08:00') + 86400000;
  const rows = await db.actionItem.findMany({
    where: {
      status: { in: openStatuses },
      deadlineAt: { lt: new Date(tomorrow + 86400000) },
      id: after ? { gt: after } : undefined,
    },
    select: {
      id: true,
      storeId: true,
      sopSnapshot: true,
      assigneeUserId: true,
      reviewerUserId: true,
      deadlineAt: true,
      actionType: true,
    },
    orderBy: { id: 'asc' },
    take: 50,
  });
  const data: Prisma.NotificationLogCreateManyInput[] = [];
  const tenantId = requestContext.requireTenant();
  const people = await pageRecipients(db, rows);
  for (const row of rows) {
    if (!row.deadlineAt) continue;
    const scene =
      row.deadlineAt < now
        ? 'OVERDUE_ALERT'
        : +row.deadlineAt >= tomorrow
          ? 'DUE_SOON'
          : 'REVIEW_DAY';
    const title =
      scene === 'OVERDUE_ALERT'
        ? '待办已超期，请跟进'
        : scene === 'DUE_SOON'
          ? '待办将于明天截止'
          : row.actionType === 'ACTION_PLAN'
            ? '行动计划今天复盘'
            : '待办今天截止';
    for (const userId of new Set([row.assigneeUserId, row.reviewerUserId])) {
      const profile = people.get(userId)!;
      if (
        !profile.stores.has(row.storeId) ||
        (row.sopSnapshot != null && !covered(row, profile.supervised))
      )
        continue;
      const base = {
        tenantId,
        userId,
        bizId: row.id,
        bizType: 'ACTION_ITEM' as const,
        scene,
        title,
        bizDate: new Date(day),
      } satisfies Partial<Prisma.NotificationLogCreateManyInput>;
      data.push({ ...base, channel: 'IN_APP', sendStatus: 'SENT', sentAt: now });
      const manager = profile.managed.has(row.storeId);
      if (scene === 'OVERDUE_ALERT' && (manager || profile.supervised.has(row.storeId))) {
        data.push({ ...base, channel: 'WECHAT_SUBSCRIBE', sendStatus: 'PENDING' });
      }
    }
  }
  if (data.length) await db.notificationLog.createMany({ data, skipDuplicates: true });
  return rows.length === 50 ? rows.at(-1)?.id : undefined;
}

export async function scanDaily(
  db: PrismaService,
  _access: StoreAccessService,
  redis: Redis,
  clock = () => new Date(),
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
        const stamp = clock();
        if (!windowOpen(stamp) || shanghaiTime(stamp).slice(0, 10) !== day)
          throw new Error('扫描窗口已结束');
        after = await db.$transaction(() => page(db, stamp, after), {
          isolationLevel: 'RepeatableRead',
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
