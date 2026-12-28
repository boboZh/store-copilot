import { ConfigService } from '@nestjs/config';
import type { WechatSubscriptionReceipt } from '@prisma/client';
import { PrismaService } from '../../infra/prisma/prisma.service';
import { templates } from './scenes';
import { WechatIam, WechatIamError } from './wechat-iam';

function preference(row: WechatSubscriptionReceipt) {
  const { membershipId, clientId, appId, scene, templateId, sequence } = row;
  return { membershipId, clientId, appId, scene, templateId, sequence, status: 'PENDING' };
}

async function settle(
  db: PrismaService,
  row: WechatSubscriptionReceipt,
  clock: () => Date,
  bindingId?: string,
) {
  await db.$transaction(async (tx) => {
    await db.lockProfiles([row.membershipId]);
    const where = { id: row.id, sequence: row.sequence, status: 'PENDING' };
    const receipt = await tx.wechatSubscriptionReceipt.findFirst({ where });
    if (!receipt) return;
    const binding = receipt.expiresAt > clock() ? (bindingId ?? null) : null;
    const status = binding ? 'ALLOWED' : 'UNKNOWN';
    const updated = await tx.wechatSubscriptionPreference.updateMany({
      where: preference(row),
      data: { status, bindingId: binding },
    });
    await tx.wechatSubscriptionReceipt.updateMany({
      where,
      data: { status: updated.count ? status : 'SUPERSEDED', sessionRef: null, nextCheckAt: null },
    });
    if (binding && updated.count) {
      await tx.notificationLog.updateMany({
        where: {
          channel: 'WECHAT_SUBSCRIBE',
          deliverySource: 'REAL',
          sendStatus: 'PENDING',
          membershipId: row.membershipId,
          clientId: row.clientId,
          appId: row.appId,
          scene: row.scene,
          templateId: row.templateId,
          preferenceSequence: row.sequence,
          bindingId: null,
        },
        data: { bindingId: binding },
      });
    }
  });
}

// Never keep database locks across C07. Only an exact, still-pending version can win.
export async function checkConsent(
  db: PrismaService,
  config: ConfigService,
  id: string,
  iam: Pick<WechatIam, 'verifyConsent'>,
  clock: () => Date,
) {
  const row = await db.wechatSubscriptionReceipt.findFirst({ where: { id, status: 'PENDING' } });
  const now = clock();
  if (!row || !row.sessionRef || (row.nextCheckAt && row.nextCheckAt > now)) return;
  if (
    row.expiresAt <= now ||
    !(await db.wechatSubscriptionPreference.count({ where: preference(row) }))
  )
    return settle(db, row, clock);
  if (
    !templates(config, row.clientId).some(
      (t) => t.app_id === row.appId && t.scene === row.scene && t.template_id === row.templateId,
    )
  )
    return;
  let bindingId: string | undefined;
  try {
    const item = await iam.verifyConsent(row.membershipId, row.sessionRef);
    if (item.status === 'AVAILABLE') bindingId = item.binding_id;
  } catch (error) {
    const retry =
      error instanceof WechatIamError &&
      (error.reason === 'UNAVAILABLE' || error.reason === 'RATE_LIMITED');
    if (retry && row.checkCount < 3) {
      const delay = Math.max(error.retryAfter ?? 0, [5, 30, 120][row.checkCount]);
      const nextCheckAt = new Date(Math.min(+row.expiresAt, +clock() + delay * 1000));
      await db.wechatSubscriptionReceipt.updateMany({
        where: { id, sequence: row.sequence, status: 'PENDING', checkCount: row.checkCount },
        data: { checkCount: { increment: 1 }, nextCheckAt },
      });
      return;
    }
  }
  await settle(db, row, clock, bindingId);
}

export async function sweepReceipts(db: PrismaService, config: ConfigService, now: Date) {
  await expireReceipts(db, now);
  return dueReceipts(db, config, now);
}

export async function expireReceipts(db: PrismaService, now: Date) {
  const expired = await db.wechatSubscriptionReceipt.findMany({
    where: { expiresAt: { lte: now } },
    orderBy: [{ expiresAt: 'asc' }, { id: 'asc' }],
    take: 50,
  });
  for (const row of expired) if (row.status === 'PENDING') await settle(db, row, () => now);
  if (expired.length)
    await db.wechatSubscriptionReceipt.deleteMany({
      where: {
        id: { in: expired.map((r) => r.id) },
        expiresAt: { lte: now },
        status: { not: 'PENDING' },
      },
    });
}

export async function dueReceipts(db: PrismaService, config: ConfigService, now: Date) {
  const mappings = templates(config, config.get<string>('IAM_MINI_CLIENT_ID', ''));
  if (!mappings.length) return [];
  return db.wechatSubscriptionReceipt.findMany({
    where: {
      status: 'PENDING',
      nextCheckAt: { lte: now },
      expiresAt: { gt: now },
      OR: mappings.map((t) => ({
        clientId: t.client_id,
        appId: t.app_id,
        scene: t.scene,
        templateId: t.template_id,
      })),
    },
    select: { id: true },
    orderBy: [{ nextCheckAt: 'asc' }, { id: 'asc' }],
    take: 50,
  });
}
