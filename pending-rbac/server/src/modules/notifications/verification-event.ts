import type { ActionItem, Prisma } from '@prisma/client';
import { requestContext } from '../../common/context/request-context';
import { PrismaService } from '../../infra/prisma/prisma.service';
import { shanghaiTime } from '../ai/ai-context';
import { memoPeople } from '../memos/memo-people';

// Record the in-app reminder and eligible subscription event atomically with the decision.
// Delivery belongs to the notification worker, never to the request transaction.
export async function verificationEvent(
  db: PrismaService,
  action: ActionItem,
  operation: 'SUBMIT_VERIFY' | 'REJECT',
  now: Date,
) {
  if (!db.inTransaction) throw new Error('整改提醒需要流转事务');
  const pending = operation === 'SUBMIT_VERIFY';
  const userId = pending ? action.reviewerUserId : action.assigneeUserId;
  if (userId === requestContext.requireUser()) return;

  const { supervisors } = await memoPeople(db, action.storeId);
  const supervisor = supervisors.some((person) => person.userId === userId);
  if (!supervisor) {
    const member = await db.userStoreRole.findFirst({
      where: { userId, storeId: action.storeId, status: 'ACTIVE', roleCode: { not: 'SUPERVISOR' } },
      select: { id: true },
    });
    if (!member) return;
  }
  const reminder: Prisma.NotificationLogCreateManyInput = {
    tenantId: requestContext.requireTenant(),
    userId,
    channel: 'IN_APP',
    scene: pending ? 'VERIFY_PENDING' : 'VERIFY_REJECTED',
    bizType: 'ACTION_ITEM',
    bizId: action.id,
    bizDate: new Date(shanghaiTime(now).slice(0, 10)),
    title: pending ? '整改已提交，请验收' : '整改已打回，请查看意见',
    sendStatus: 'SENT',
    sentAt: now,
  };
  const data = [reminder];
  if (pending && supervisor) {
    // A resubmission after today's window belongs to tomorrow's delivery quota.
    const offset = shanghaiTime(now).slice(11, 16) >= '09:30' ? 86400000 : 0;
    const bizDate = new Date(+reminder.bizDate + offset);
    const channel = 'WECHAT_SUBSCRIBE' as const;
    // Touch pending rows too. A worker that saw the earlier rejection must
    // conflict on this row instead of skipping the newer submission.
    // Only INELIGIBLE is known to have been skipped before a provider call.
    await db.notificationLog.updateMany({
      where: {
        userId,
        channel,
        scene: reminder.scene,
        bizId: action.id,
        bizDate,
        OR: [{ sendStatus: 'PENDING' }, { sendStatus: 'SKIPPED', errorMsg: 'INELIGIBLE' }],
      },
      data: { sendStatus: 'PENDING', errorMsg: null },
    });
    data.push({ ...reminder, bizDate, channel, sendStatus: 'PENDING', sentAt: null });
  }
  await db.notificationLog.createMany({ data, skipDuplicates: true });
}
