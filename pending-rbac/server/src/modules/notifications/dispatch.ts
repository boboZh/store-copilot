import type { ActionItem } from '@prisma/client';
import { PrismaService } from '../../infra/prisma/prisma.service';
import { requestContext } from '../../common/context/request-context';
import { shanghaiTime } from '../ai/ai-context';

export async function dispatchEvent(
  db: PrismaService,
  action: ActionItem,
  managerUserId: string | undefined,
) {
  if (action.riskLevel !== 'FOOD_SAFETY_REDLINE' || action.assigneeUserId === action.reviewerUserId)
    return;
  if (!db.inTransaction) throw new Error('派单事件需要确认事务');
  const wechat = action.assigneeUserId === managerUserId;
  const data = {
    tenantId: requestContext.requireTenant(),
    userId: action.assigneeUserId,
    scene: 'FOOD_SAFETY_DISPATCH',
    bizType: 'ACTION_ITEM',
    bizId: action.id,
    bizDate: new Date(shanghaiTime(action.createdAt).slice(0, 10)),
    title: action.title,
  } as const;
  if (wechat)
    await db.notificationLog.create({
      data: { ...data, channel: 'WECHAT_SUBSCRIBE', sendStatus: 'PENDING', sentAt: null },
    });
  await db.notificationLog.create({
    data: { ...data, channel: 'IN_APP', sendStatus: 'SENT', sentAt: action.createdAt },
  });
}
