import type { ConfigService } from '@nestjs/config';
import { eventOrigins, EventOrigin } from './scenes';
import { ActionItem } from '@prisma/client';
import { Models } from '../../infra/prisma/prisma.service';
import { localCandidates, taskDuties } from '../permissions/eligibility';

// Persist events with the source transaction. Delivery performs its own live checks.
export async function dispatchEvent(tx: Models, action: ActionItem, config?: ConfigService) {
  return dispatchEvents(tx, [action], config);
}

export async function dispatchEvents(
  tx: Models,
  actions: readonly ActionItem[],
  config?: ConfigService,
) {
  const dispatches = actions.filter(
    (action) =>
      action.status === 'TODO' &&
      action.riskLevel === 'FOOD_SAFETY_REDLINE' &&
      action.assigneeMembershipId !== action.reviewerMembershipId &&
      action.assigneeMembershipId !== action.creatorMembershipId,
  );
  const groups = new Map<string, ActionItem[]>();
  for (const action of dispatches) {
    const key = `${action.storeId}:${action.actionType}`;
    const group = groups.get(key);
    if (group) group.push(action);
    else groups.set(key, [action]);
  }

  const inAppActions = new Set<ActionItem>();
  const wechatActions = new Set<ActionItem>();
  for (const group of groups.values()) {
    const { storeId, actionType } = group[0];
    // Both creation paths are single-store. A direct SOP suggestion uses the inspection duty.
    const execute =
      actionType === 'SOP_SUGGESTION'
        ? taskDuties.SOP_SUGGESTION.INSPECTION.execute.operations
        : taskDuties[actionType].execute;
    const recipients = new Set(group.map((action) => action.assigneeMembershipId));
    const visible = await localCandidates(
      tx,
      ['notification.read', ...execute],
      [storeId],
      undefined,
      [...recipients],
    );
    const allowed = new Set(visible.map((p) => p.membershipId));
    for (const action of group)
      if (allowed.has(action.assigneeMembershipId)) inAppActions.add(action);
    const candidates = await localCandidates(tx, execute, [storeId], undefined, [...recipients]);
    const qualified = new Set(candidates.map((person) => person.membershipId));
    for (const action of group) {
      if (qualified.has(action.assigneeMembershipId)) wechatActions.add(action);
    }
  }
  const origin = await eventOrigins(
    tx,
    config,
    'FOOD_SAFETY_DISPATCH',
    [...wechatActions].map((a) => a.assigneeMembershipId),
  );
  const ids: string[] = [];
  for (const action of dispatches) {
    const id = await persistDispatch(
      tx,
      action,
      inAppActions.has(action),
      wechatActions.has(action) ? origin(action.assigneeMembershipId) : undefined,
    );
    if (id) ids.push(id);
  }
  return ids;
}

async function persistDispatch(
  tx: Models,
  action: ActionItem,
  inApp: boolean,
  wechat: EventOrigin | undefined,
) {
  const data = {
    tenantId: action.tenantId,
    membershipId: action.assigneeMembershipId,
    accountId: action.assigneeAccountId,
    nameSnapshot: action.assigneeNameSnapshot,
    scene: 'FOOD_SAFETY_DISPATCH',
    bizType: 'ACTION_ITEM',
    bizId: action.id,
    bizDate: new Date(new Date(action.createdAt.getTime() + 28800000).toISOString().slice(0, 10)),
    title: action.title,
  } as const;
  if (inApp)
    await tx.notificationLog.create({
      data: { ...data, channel: 'IN_APP', sendStatus: 'SENT', sentAt: action.createdAt },
    });
  if (wechat) {
    const event = await tx.notificationLog.create({
      data: { ...data, channel: 'WECHAT_SUBSCRIBE', sendStatus: 'PENDING', ...wechat },
      select: { id: true },
    });
    if (wechat.deliverySource === 'REAL') return event.id;
  }
}
