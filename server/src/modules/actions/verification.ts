import { ConflictException, ForbiddenException } from '@nestjs/common';
import { ActionItem, ActionItemStatus, Prisma } from '@prisma/client';
import { requestContext } from '../../common/context/request-context';
import { PrismaService } from '../../infra/prisma/prisma.service';
import { verificationEvent } from '../notifications/verification-event';
import { StoreAccessService } from '../permissions/store-access.service';
import { openStatuses } from '../transfers/transfer-inputs';
import { lockWorkStore } from '../transfers/work-store-lock';
import { reviewDue } from './action-plan';

const latestVerification = {
  where: { logType: { in: ['SUBMIT_VERIFY', 'APPROVE', 'REJECT'] } },
  orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
  select: { logType: true },
  take: 1,
} satisfies Prisma.ActionItemLogFindManyArgs;

// Only consider the authorized slice. Later transfers and deferrals are not review decisions.
export async function rejectedIds(db: PrismaService, ids: string[]) {
  if (!ids.length) return new Set<string>();
  const candidates = await db.actionItem.findMany({
    where: {
      id: { in: ids },
      actionType: 'COMPLIANCE_FIX',
      status: 'TODO',
      logs: { some: { logType: 'REJECT' } },
    },
    select: { id: true, logs: latestVerification },
  });
  return new Set(
    candidates.filter((row) => row.logs[0]?.logType === 'REJECT').map((row) => row.id),
  );
}

export type Verification =
  | {
      type: 'SUBMIT_VERIFY' | 'SUBMIT_PREP' | 'COMPLETE';
      content_text: string;
      image_urls: string[];
    }
  | { type: 'APPROVE' | 'REJECT' | 'CLOSE'; content_text: string };

export function checkOperation(action: ActionItem, input: Verification): ActionItemStatus {
  const submitting = input.type === 'SUBMIT_PREP' || input.type === 'SUBMIT_VERIFY';
  if ((submitting ? action.assigneeUserId : action.reviewerUserId) !== requestContext.requireUser())
    throw new ForbiddenException('仅当前执行人可提交，复核人可办理复核或销项');
  if (!openStatuses.includes(action.status)) throw new ConflictException('待办已闭环');
  const prep = action.actionType === 'NEW_STORE_PREP';
  const fix = action.actionType === 'COMPLIANCE_FIX';
  switch (input.type) {
    case 'SUBMIT_VERIFY':
    case 'SUBMIT_PREP':
      if (action.status === 'TODO' && (input.type === 'SUBMIT_VERIFY' ? fix : prep))
        return 'IN_PROGRESS_OR_VERIFY';
      break;
    case 'APPROVE':
    case 'REJECT':
      if ((fix || prep) && action.status === 'IN_PROGRESS_OR_VERIFY')
        return input.type === 'APPROVE' ? 'DONE' : 'TODO';
      break;
    case 'COMPLETE':
      if (prep || reviewDue(action)) return 'DONE';
      break;
    case 'CLOSE':
      if (prep) return 'CLOSED';
      break;
  }
  throw new ConflictException('当前待办无法执行该操作，请刷新后核对');
}

export async function verifyAction(
  db: PrismaService,
  access: StoreAccessService,
  id: string,
  input: Verification,
): Promise<ActionItem> {
  const user = requestContext.requireUser();
  const origin = await db.actionItem.findFirstOrThrow({ where: { id }, select: { storeId: true } });
  await lockWorkStore(db, origin.storeId);
  const action = await db.actionItem.findFirstOrThrow({
    where: { id, storeId: origin.storeId },
    include: { logs: latestVerification },
  });
  const { stores, supervised, bindings } = await access.current();
  const operator =
    bindings.find((b) => b.storeId === action.storeId && b.roleCode !== 'SUPERVISOR') ??
    bindings.find((b) => b.roleCode === 'SUPERVISOR' && supervised.has(action.storeId));
  if (!stores.has(action.storeId) || !operator) throw new ForbiddenException('无门店权限');
  const status = checkOperation(action, input);
  if (
    (input.type === 'APPROVE' || input.type === 'REJECT') &&
    action.logs[0]?.logType !== 'SUBMIT_VERIFY'
  )
    throw new ConflictException('没有可复核的提交，请刷新后核对');

  const result = await db.actionItem.updateMany({
    where: {
      id,
      revision: action.revision,
      status: action.status,
      actionType: action.actionType,
      assigneeUserId: action.assigneeUserId,
      reviewerUserId: action.reviewerUserId,
    },
    data: {
      status,
      closeReason: status === 'CLOSED' ? input.content_text : null,
      completedAt: status === 'DONE' ? new Date() : null,
    },
  });
  if (result.count !== 1) throw new ConflictException('待办状态已变化，请重新核对');
  const log = await db.actionItemLog.create({
    data: {
      tenantId: requestContext.requireTenant(),
      actionItemId: id,
      logType:
        input.type === 'COMPLETE'
          ? 'PROGRESS'
          : input.type === 'SUBMIT_PREP'
            ? 'SUBMIT_VERIFY'
            : input.type,
      meta:
        input.type === 'COMPLETE'
          ? {
              operation:
                action.actionType === 'ACTION_PLAN' ? 'REVIEW_COMPLETE' : 'DIRECT_COMPLETE',
            }
          : undefined,
      operatorUserId: user,
      operatorNameSnapshot: operator.userNameSnapshot,
      contentText: input.content_text,
      imageUrls: 'image_urls' in input ? input.image_urls : [],
    },
  });
  if (
    action.actionType === 'COMPLIANCE_FIX' &&
    (input.type === 'SUBMIT_VERIFY' || input.type === 'REJECT')
  )
    await verificationEvent(db, action, input.type, log.createdAt);
  return db.actionItem.findFirstOrThrow({ where: { id } });
}
