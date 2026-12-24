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
  await db.notificationLog.create({
    data: {
      tenantId: requestContext.requireTenant(),
      userId: action.assigneeUserId,
      channel: wechat ? 'WECHAT_SUBSCRIBE' : 'IN_APP',
      scene: 'FOOD_SAFETY_DISPATCH',
      bizType: 'ACTION_ITEM',
      bizId: action.id,
      bizDate: new Date(shanghaiTime(action.createdAt).slice(0, 10)),
      title: action.title,
      sendStatus: wechat ? 'PENDING' : 'SENT',
      sentAt: wechat ? null : action.createdAt,
    },
  });
}
