import { jobAccess } from '../permissions/jobs-v2';
import { businessAccess } from '../permissions/business-v2';
import { MemoCard } from '@prisma/client';
import { requestContext } from '../../common/context/request-context';
import { PrismaService } from '../../infra/prisma/prisma.service';
import { shanghaiTime } from '../../common/time/shanghai';
import { localCandidates } from '../permissions/eligibility';
import { ConflictException } from '@nestjs/common';

export function pinned(code: string, risk: string) {
  return code === 'COMPLAINT' && risk === 'FOOD_SAFETY_REDLINE';
}

export async function prepareMemoNotices(
  db: PrismaService,
  storeId: string,
  codes: string[],
  target?: string | null,
) {
  if (!businessAccess() && !jobAccess()) return;
  if (target)
    await localCandidates(
      db,
      ['notification.read', 'memo.handover.read', 'memo.handover.ack'],
      [storeId],
      undefined,
      [target],
    );
  if (codes.includes('LOSS'))
    await localCandidates(
      db,
      ['notification.read', 'memo.managed.read', 'loss.alert.read'],
      [storeId],
    );
  if (codes.includes('COMPLAINT'))
    await localCandidates(db, ['notification.read', 'memo.managed.read'], [storeId]);
}

export async function notifyRisk(db: PrismaService, storeId: string, code: string, card: MemoCard) {
  const loss = code === 'LOSS';
  if (!loss && !pinned(code, card.riskLevel)) return;
  if (loss) {
    // Serialize the threshold check and daily deduplication across different source cards.
    const lock =
      businessAccess() || jobAccess()
        ? await db.lockBusinessStore(storeId)
        : await db.store.updateMany({
            where: { id: storeId, status: 'ACTIVE' },
            data: { status: 'ACTIVE' },
          });
    if (!lock.count) throw new ConflictException('门店不可用');
  }
  const now = new Date();
  if (loss && !(await db.lossAlerts([storeId], now, card.id)).has(storeId)) return;
  const candidates = await localCandidates(
    db,
    loss
      ? ['notification.read', 'memo.managed.read', 'loss.alert.read']
      : ['notification.read', 'memo.managed.read'],
    [storeId],
  );
  const users = new Set(candidates.map((p) => p.membershipId));
  if (!users.size) return;
  const bizDate = new Date(shanghaiTime(now).slice(0, 10));
  const scene = loss ? 'LOSS_FREQ_ALERT' : 'FOOD_SAFETY_COMPLAINT';
  if (loss) {
    const prior = await db.notificationLog.findMany({
      where: {
        scene,
        channel: 'IN_APP',
        bizType: 'MEMO_CARD',
        bizDate,
        membershipId: { in: [...users] },
      },
      select: { membershipId: true, bizId: true },
    });
    const local = new Set(
      (
        await db.memoCard.findMany({
          where: { id: { in: prior.map((row) => row.bizId) }, memo: { storeId } },
          select: { id: true },
        })
      ).map((row) => row.id),
    );
    for (const row of prior) if (local.has(row.bizId)) users.delete(row.membershipId);
  }
  const profiles = await db.businessProfile.findMany({
    where: { membershipId: { in: [...users] } },
  });
  if (users.size)
    await db.notificationLog.createMany({
      skipDuplicates: true,
      data: profiles.map(({ membershipId, accountId, nameSnapshot }) => ({
        membershipId,
        accountId,
        nameSnapshot,
        tenantId: requestContext.requireTenant(),
        scene,
        bizDate,
        channel: 'IN_APP' as const,
        bizId: card.id,
        bizType: 'MEMO_CARD' as const,
        title: loss ? '门店报损已达到预警阈值' : '有一条食安红线客诉需要查看',
        sendStatus: 'PENDING' as const,
      })),
    });
}
