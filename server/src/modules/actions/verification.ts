import { ConflictException, ForbiddenException } from '@nestjs/common';
import { ActionItem, ActionItemStatus } from '@prisma/client';
import { requestContext } from '../../common/context/request-context';
import { Operation } from '../permissions/catalog';
import { open, reviewDue } from './action-access';

export type Verification =
  | {
      type: 'SUBMIT_VERIFY' | 'SUBMIT_PREP' | 'COMPLETE';
      content_text: string;
      image_urls: string[];
    }
  | { type: 'APPROVE' | 'REJECT' | 'CLOSE'; content_text: string };

export function verificationOperation(
  row: ActionItem,
  input: Verification,
): { op: Operation; status: ActionItemStatus } {
  const submitting = input.type === 'SUBMIT_VERIFY' || input.type === 'SUBMIT_PREP';
  const id = requestContext.requireSubject().membershipId;
  if ((submitting ? row.assigneeMembershipId : row.reviewerMembershipId) !== id)
    throw new ForbiddenException('仅实际执行人可提交，实际复核人可办理复核或销项');
  if (!open(row)) throw new ConflictException('待办已闭环');
  const prep = row.actionType === 'NEW_STORE_PREP';
  const fix = row.actionType === 'COMPLIANCE_FIX';
  switch (input.type) {
    case 'SUBMIT_VERIFY':
      if (fix && row.status === 'TODO')
        return { op: 'action.rectify.execute', status: 'IN_PROGRESS_OR_VERIFY' };
      break;
    case 'SUBMIT_PREP':
      if (prep && row.status === 'TODO')
        return { op: 'action.prep.execute', status: 'IN_PROGRESS_OR_VERIFY' };
      break;
    case 'APPROVE':
    case 'REJECT':
      if ((prep || fix) && row.status === 'IN_PROGRESS_OR_VERIFY')
        return {
          op: prep ? 'action.prep.review' : 'action.rectify.review',
          status: input.type === 'APPROVE' ? 'DONE' : 'TODO',
        };
      break;
    case 'COMPLETE':
      if (reviewDue(row, new Date())) return { op: 'action.plan.review', status: 'DONE' };
      if (prep) return { op: 'action.prep.complete', status: 'DONE' };
      break;
    case 'CLOSE':
      if (prep) return { op: 'action.prep.close', status: 'CLOSED' };
      break;
  }
  throw new ConflictException('当前待办无法执行该操作，请刷新后核对');
}
export function unchanged(row: ActionItem) {
  const { id, revision, status, actionType, assigneeMembershipId, reviewerMembershipId, storeId } =
    row;
  return { id, revision, status, actionType, assigneeMembershipId, reviewerMembershipId, storeId };
}
export function operator(name: string) {
  const { membershipId, accountId, tenantId } = requestContext.requireSubject();
  return {
    tenantId,
    operatorMembershipId: membershipId,
    operatorAccountId: accountId,
    operatorNameSnapshot: name,
  };
}
