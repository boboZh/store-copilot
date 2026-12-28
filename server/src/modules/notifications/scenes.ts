import { ActionItem } from '@prisma/client';
import { Models } from '../../infra/prisma/prisma.service';
import { verifiedSources } from '../actions/action-sources';
import type { ProposedTask } from '../actions/responsibility';
import type { Operation } from '../permissions/catalog';
import { openStatuses } from '../transfers/transfer-inputs';
import { duties, notificationDuties } from './access';

type Has = (op: Operation) => boolean;
export type SubscriptionScene = 'FOOD_SAFETY_DISPATCH' | 'VERIFY_PENDING' | 'OVERDUE_ALERT';

// A redline risk alone is not a dispatch. Memo conversions and ordinary
// transfers do not create a subscription event for the new assignee.
export async function dispatchesFor(tx: Models, tasks: ActionItem[], id: string, has: Has) {
  if (!has('wechat.dispatch.receive')) return new Set<string>();
  const ids = tasks
    .filter((a) => a.status === 'TODO' && duties(a, 'FOOD_SAFETY_DISPATCH', id).length)
    .map((a) => a.id);
  if (!ids.length) return new Set<string>();
  const events = await tx.notificationLog.findMany({
    where: {
      membershipId: id,
      channel: 'WECHAT_SUBSCRIBE',
      scene: 'FOOD_SAFETY_DISPATCH',
      bizType: 'ACTION_ITEM',
      bizId: { in: ids },
    },
    select: { bizId: true },
  });
  return new Set(events.map((event) => event.bizId));
}

// An application concerns the acting member only. A future delivery has stricter
// time/status checks and independently verifies the actual recipient and consent.
export function taskScenes(a: ActionItem, id: string, has: Has, dispatched: Set<string>) {
  const scenes: SubscriptionScene[] = [];
  if (
    dispatched.has(a.id) &&
    a.status === 'TODO' &&
    has('wechat.dispatch.receive') &&
    duties(a, 'FOOD_SAFETY_DISPATCH', id).some((ops) => ops.every(has))
  )
    scenes.push('FOOD_SAFETY_DISPATCH');
  if (
    a.assigneeMembershipId !== id &&
    has('wechat.verify.receive') &&
    duties(a, 'VERIFY_PENDING', id).some((ops) => ops.every(has))
  )
    scenes.push('VERIFY_PENDING');
  if (
    a.deadlineAt &&
    has('wechat.overdue.receive') &&
    duties(a, 'OVERDUE_ALERT', id).some((ops) => ops.every(has))
  )
    scenes.push('OVERDUE_ALERT');
  return scenes;
}

export async function memoScenes(tx: Models, id: string, stores: string[], has: Has) {
  const result = new Map<string, Set<SubscriptionScene>>();
  if (
    !stores.length ||
    !has('memo.create') ||
    !has('action.read') ||
    !(
      has('wechat.dispatch.receive') ||
      has('wechat.overdue.receive') ||
      has('wechat.verify.receive')
    )
  )
    return result;
  const allowed = new Set(stores);
  const tasks = await tx.actionItem.findMany({
    where: {
      storeId: { in: stores },
      status: { in: openStatuses },
      OR: [{ assigneeMembershipId: id }, { reviewerMembershipId: id }],
    },
  });
  const verified = await verifiedSources(tx, tasks, { stores: allowed, has });
  const dispatched = await dispatchesFor(tx, tasks, id, has);
  for (const task of tasks) {
    if (!verified.has(task.id)) continue;
    const set = result.get(task.storeId) ?? new Set<SubscriptionScene>();
    for (const scene of taskScenes(task, id, has, dispatched)) set.add(scene);
    result.set(task.storeId, set);
  }
  return result;
}

export function inspectionScenes(items: ProposedTask[], id: string, has: Has) {
  const scenes = new Set<SubscriptionScene>();
  if (!has('inspection.confirm')) return [];
  for (const item of items) {
    const assignee = item.assignee_membership_id === id,
      reviewer = item.reviewer_membership_id === id;
    const duty = notificationDuties(item.action_type, 'INSPECTION');
    if (
      item.action_type === 'COMPLIANCE_FIX' &&
      reviewer &&
      !assignee &&
      duty.review.every(has) &&
      has('wechat.verify.receive')
    )
      scenes.add('VERIFY_PENDING');
    if (
      item.deadline_at &&
      has('wechat.overdue.receive') &&
      ((reviewer && duty.review.every(has)) || (assignee && duty.execute.every(has)))
    )
      scenes.add('OVERDUE_ALERT');
  }
  return [...scenes];
}
