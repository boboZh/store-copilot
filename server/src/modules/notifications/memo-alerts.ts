import { MemoCard } from '@prisma/client';
import { requestContext } from '../../common/context/request-context';
import { PrismaService } from '../../infra/prisma/prisma.service';
import { shanghaiTime } from '../ai/ai-context';
import { memoPeople } from '../memos/memo-people';
import { lockWorkStore } from '../transfers/work-store-lock';

export function pinned(code: string, risk: string) {
  return code === 'COMPLAINT' && risk === 'FOOD_SAFETY_REDLINE';
}

export async function notifyRisk(db: PrismaService, storeId: string, code: string, card: MemoCard) {
  const loss = code === 'LOSS';
  if (!loss && !pinned(code, card.riskLevel)) return;
  if (loss) {
    // Serialize the threshold check and daily deduplication across different source cards.
    await lockWorkStore(db, storeId);
  }
  const now = new Date();
  if (loss && !(await db.lossAlerts([storeId], now, card.id)).has(storeId)) return;
  const { assignees, supervisors } = await memoPeople(db, storeId);
  const users = new Set(supervisors.map((p) => p.userId));
  if (!loss) for (const p of assignees) users.add(p.userId);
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
        userId: { in: [...users] },
      },
      select: { userId: true, bizId: true },
    });
    const local = new Set(
      (
        await db.memoCard.findMany({
          where: { id: { in: prior.map((row) => row.bizId) }, memo: { storeId } },
          select: { id: true },
        })
      ).map((row) => row.id),
    );
    for (const row of prior) if (local.has(row.bizId)) users.delete(row.userId);
  }
  if (users.size)
    await db.notificationLog.createMany({
      skipDuplicates: true,
      data: [...users].map((userId) => ({
        userId,
        tenantId: requestContext.requireTenant(),
        scene,
        bizDate,
        channel: 'IN_APP' as const,
        bizId: card.id,
        bizType: 'MEMO_CARD' as const,
        title: loss ? '门店报损已达到预警阈值' : '有一条食安红线客诉需要查看',
        sendStatus: 'SENT' as const,
        sentAt: now,
      })),
    });
}
