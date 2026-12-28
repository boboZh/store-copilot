import { ActionItem, Prisma } from '@prisma/client';
import { requestContext } from '../../common/context/request-context';
import { Models } from '../../infra/prisma/prisma.service';
import { Operation } from '../permissions/catalog';
import { taskDuties } from '../permissions/eligibility';
export { covered, sourceStores } from './action-sources';
export type TaskScope = { stores: Set<string>; has: (op: Operation) => boolean };
export function participant(row: ActionItem) {
  const id = requestContext.requireSubject().membershipId;
  return [row.assigneeMembershipId, row.reviewerMembershipId, row.creatorMembershipId].includes(id);
}
export const open = (row: ActionItem) =>
  row.status === 'TODO' || row.status === 'IN_PROGRESS_OR_VERIFY';
export const latestVerification = {
  where: { logType: { in: ['SUBMIT_VERIFY', 'APPROVE', 'REJECT'] } },
  orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
  select: { logType: true },
  take: 1,
} satisfies Prisma.ActionItemLogFindManyArgs;
export async function latestDecisions(db: Models, ids: string[]) {
  const rows = ids.length
    ? await db.actionItem.findMany({
        where: { id: { in: ids } },
        select: { id: true, logs: latestVerification },
      })
    : [];
  return new Map(rows.map((row) => [row.id, row.logs[0]?.logType]));
}
export async function reviewerReceipts(db: Models, rows: ActionItem[]) {
  const { membershipId } = requestContext.requireSubject();
  const candidates = rows.filter((row) => row.reviewerMembershipId === membershipId);
  if (!candidates.length) return new Set<string>();
  const receipts = await db.actionItemLog.findMany({
    where: {
      logType: 'TRANSFER',
      AND: [
        { meta: { path: ['kind'], equals: 'REVIEWER' } },
        { meta: { path: ['to', 'membershipId'], equals: membershipId } },
      ],
      OR: candidates.map((row) => ({
        actionItemId: row.id,
        meta: { path: ['storeId'], equals: row.storeId },
      })),
    },
    select: { actionItemId: true },
    distinct: ['actionItemId'],
  });
  return new Set(receipts.map((log) => log.actionItemId));
}
export async function reviewerReceipt(db: Models, row: ActionItem) {
  return (await reviewerReceipts(db, [row])).has(row.id);
}
export function reviewDue(row: ActionItem, now: Date) {
  const day = (date: Date) => Math.floor((date.getTime() + 28800000) / 86400000);
  return row.actionType === 'ACTION_PLAN' && !!row.deadlineAt && day(now) >= day(row.deadlineAt);
}
export async function capabilities(
  db: Models,
  row: ActionItem,
  has: TaskScope['has'],
  submitted: boolean,
  now: Date,
  receipts?: ReadonlySet<string>,
) {
  const { membershipId } = requestContext.requireSubject();
  const reviewer = row.reviewerMembershipId === membershipId;
  const executor = row.assigneeMembershipId === membershipId;
  const ops: Operation[] = [];
  if (reviewer && row.actionType === 'ACTION_PLAN' && taskDuties.ACTION_PLAN.review.every(has))
    ops.push('action.plan.create');
  if (!open(row)) return ops.filter(has);
  if (reviewer) {
    if (has('action.transfer')) ops.push('action.transfer');
    else if (
      has('action.received.transfer') &&
      (receipts ? receipts.has(row.id) : await reviewerReceipt(db, row))
    )
      ops.push('action.received.transfer');
    if (row.actionType !== 'SOP_SUGGESTION') ops.push('action.defer');
  }
  if (row.actionType === 'ACTION_PLAN') {
    if ((executor && has('action.plan.execute')) || (reviewer && has('action.plan.review')))
      ops.push('action.plan.progress');
    if (reviewer && reviewDue(row, now)) ops.push('action.plan.review');
  }
  const prep = row.actionType === 'NEW_STORE_PREP';
  if (prep || row.actionType === 'COMPLIANCE_FIX') {
    if (executor && row.status === 'TODO')
      ops.push(prep ? 'action.prep.execute' : 'action.rectify.execute');
    if (reviewer && submitted && row.status === 'IN_PROGRESS_OR_VERIFY')
      ops.push(prep ? 'action.prep.review' : 'action.rectify.review');
    if (reviewer && prep) ops.push('action.prep.complete', 'action.prep.close');
  }
  return ops.filter(has);
}
