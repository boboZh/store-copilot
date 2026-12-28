import type { ConfigService } from '@nestjs/config';
import { eventOrigins } from './scenes';
import type { ActionItem, Prisma } from '@prisma/client';
import { requestContext } from '../../common/context/request-context';
import { Models } from '../../infra/prisma/prisma.service';
import { localCandidates, taskDuties } from '../permissions/eligibility';
// Record the in-app reminder and eligible subscription event atomically with the decision.
// Delivery belongs to the notification worker, never to the request transaction.
export async function verificationEvent(
  db: Models,
  action: ActionItem,
  operation: 'SUBMIT_VERIFY' | 'REJECT',
  now: Date,
  config?: ConfigService,
) {
  const pending = operation === 'SUBMIT_VERIFY';
  const membershipId = pending ? action.reviewerMembershipId : action.assigneeMembershipId;
  if (membershipId === requestContext.requireSubject().membershipId) return;
  const duties = taskDuties.COMPLIANCE_FIX;
  const qualified = await localCandidates(
    db,
    pending ? duties.review : duties.execute,
    [action.storeId],
    undefined,
    [membershipId],
  );
  if (!qualified.length) return;
  const local = new Date(now.getTime() + 28800000).toISOString();
  const reminder: Prisma.NotificationLogCreateManyInput = {
    tenantId: requestContext.requireTenant(),
    membershipId,
    accountId: qualified[0].accountId,
    nameSnapshot: pending ? action.reviewerNameSnapshot : action.assigneeNameSnapshot,
    channel: 'IN_APP',
    scene: pending ? 'VERIFY_PENDING' : 'VERIFY_REJECTED',
    bizType: 'ACTION_ITEM',
    bizId: action.id,
    bizDate: new Date(local.slice(0, 10)),
    title: pending ? '整改已提交，请验收' : '整改已打回，请查看意见',
    sendStatus: 'PENDING',
    sentAt: null,
  };
  const data: Prisma.NotificationLogCreateManyInput[] = [];
  const inApp = await localCandidates(
    db,
    ['notification.read', ...(pending ? duties.review : duties.execute)],
    [action.storeId],
    undefined,
    [membershipId],
  );
  // Reuse today's row only when nothing was delivered. Updating even a pending
  // row fences a worker that is still evaluating the previous decision.
  async function schedule(channel: 'IN_APP' | 'WECHAT_SUBSCRIBE', bizDate: Date) {
    // Settle locks the preference before filling an existing event's binding.
    // Follow that order so resubmissions detect a stale consent snapshot first.
    const origin =
      channel === 'IN_APP'
        ? undefined
        : (await eventOrigins(db, config, 'VERIFY_PENDING', [membershipId]))(membershipId);
    await db.notificationLog.updateMany({
      where: {
        membershipId,
        channel,
        scene: reminder.scene,
        bizId: action.id,
        bizDate,
        attemptId: null,
        OR: [{ sendStatus: 'PENDING' }, { sendStatus: 'SKIPPED', errorMsg: 'INELIGIBLE' }],
      },
      data: { sendStatus: 'PENDING', errorMsg: null },
    });
    data.push({ ...reminder, bizDate, channel, ...origin });
  }
  if (inApp.length) await schedule('IN_APP', new Date(local.slice(0, 10)));
  if (pending) {
    // A resubmission after today's window belongs to tomorrow's delivery quota.
    const offset = local.slice(11, 16) >= '09:30' ? 86400000 : 0;
    const bizDate = new Date(+reminder.bizDate + offset);
    await schedule('WECHAT_SUBSCRIBE', bizDate);
  }
  if (data.length) await db.notificationLog.createMany({ data, skipDuplicates: true });
}
