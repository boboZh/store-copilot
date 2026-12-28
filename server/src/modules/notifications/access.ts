import type { ActionItem, NotificationLog, Scene } from '@prisma/client';
import { Models } from '../../infra/prisma/prisma.service';
import { verifiedSources } from '../actions/action-sources';
import { latestVerification, open } from '../actions/action-access';
import { Operation } from '../permissions/catalog';
import { recipientAccess, taskDuties } from '../permissions/eligibility';
import { shanghaiTime } from '../../common/time/shanghai';

export function due(row: ActionItem, now: Date) {
  if (!row.deadlineAt || !open(row)) return;
  if (row.deadlineAt < now) return 'OVERDUE_ALERT';
  const day = shanghaiTime(row.deadlineAt).slice(0, 10);
  if (day === shanghaiTime(now).slice(0, 10)) return 'REVIEW_DAY';
  if (day === shanghaiTime(new Date(+now + 86400000)).slice(0, 10)) return 'DUE_SOON';
}

// A direct SOP task may have a reviewer without pool rights, including after handover.
export function notificationDuties(
  type: ActionItem['actionType'],
  source: 'INSPECTION' | 'PROMOTED',
) {
  if (type !== 'SOP_SUGGESTION') return taskDuties[type];
  const sop = taskDuties.SOP_SUGGESTION[source];
  return {
    execute: sop.execute.operations,
    review: source === 'INSPECTION' ? (['action.read'] as const) : sop.poolReview.operations,
  };
}

export function duties(row: ActionItem, scene: Scene, id: string) {
  const type = row.actionType;
  const { execute, review } = notificationDuties(
    type,
    row.sopSnapshot === null ? 'INSPECTION' : 'PROMOTED',
  );
  const assignee = row.assigneeMembershipId === id,
    reviewer = row.reviewerMembershipId === id;
  switch (scene) {
    case 'FOOD_SAFETY_DISPATCH':
      return row.riskLevel === 'FOOD_SAFETY_REDLINE' &&
        assignee &&
        !reviewer &&
        row.creatorMembershipId !== id
        ? [execute]
        : [];
    case 'VERIFY_PENDING':
      return type === 'COMPLIANCE_FIX' && reviewer ? [review] : [];
    case 'VERIFY_REJECTED':
      return type === 'COMPLIANCE_FIX' && assignee ? [execute] : [];
    case 'DUE_SOON':
    case 'REVIEW_DAY':
    case 'OVERDUE_ALERT':
      return [...(assignee ? [execute] : []), ...(reviewer ? [review] : [])];
    default:
      return [];
  }
}

type Event = Pick<NotificationLog, 'membershipId' | 'accountId' | 'bizType' | 'bizId' | 'scene'>;
type Requirement = {
  stores: string[];
  ops: readonly Operation[];
  event: Event;
  memo: string | null;
};

// Group identical duties, never union different roles or source scopes.
export async function eligible<T extends Event>(
  tx: Models,
  events: T[],
  now: Date,
  grant?: string,
  channel: 'WECHAT_SUBSCRIBE' | 'IN_APP' = 'IN_APP',
) {
  const ids = (type: Event['bizType']) =>
    events.filter((e) => e.bizType === type).map((e) => e.bizId);
  const tasks = ids('ACTION_ITEM').length
    ? await tx.actionItem.findMany({
        where: { id: { in: ids('ACTION_ITEM') } },
        include: {
          logs: { ...latestVerification, select: { logType: true, operatorMembershipId: true } },
        },
      })
    : [];
  const sources = await verifiedSources(tx, tasks);
  const actions = new Map(tasks.map((a) => [a.id, a]));
  const cards = ids('MEMO_CARD').length
    ? await tx.memoCard.findMany({
        where: { id: { in: ids('MEMO_CARD') }, category: { workstream: 'A' } },
        include: {
          memo: { select: { storeId: true, handoverTargetMembershipId: true } },
          category: { select: { code: true } },
        },
      })
    : [];
  const byCard = new Map(cards.map((c) => [c.id, c]));
  const requirements: Requirement[] = [];
  function add(e: Event, stores: string[], ops: readonly Operation[], memo: string | null = null) {
    if (channel === 'WECHAT_SUBSCRIBE') {
      const receive =
        e.scene === 'FOOD_SAFETY_DISPATCH'
          ? 'wechat.dispatch.receive'
          : e.scene === 'VERIFY_PENDING'
            ? 'wechat.verify.receive'
            : e.scene === 'OVERDUE_ALERT'
              ? 'wechat.overdue.receive'
              : null;
      if (!receive || e.bizType !== 'ACTION_ITEM') return;
      ops = [receive, ...ops];
    } else ops = ['notification.read', ...ops];
    requirements.push({ stores, ops, event: e, memo });
  }
  for (const e of events) {
    if (e.bizType === 'ACTION_ITEM') {
      const a = actions.get(e.bizId),
        stores = sources.get(e.bizId);
      if (!a || !stores) continue;
      // Historical reads still require today's duty, not an unhandled task.
      if (!grant) {
        if (!open(a)) continue;
        if (e.scene === 'FOOD_SAFETY_DISPATCH' && a.status !== 'TODO') continue;
        if (e.scene === 'VERIFY_PENDING' || e.scene === 'VERIFY_REJECTED') {
          const pending = e.scene === 'VERIFY_PENDING';
          if (
            a.status !== (pending ? 'IN_PROGRESS_OR_VERIFY' : 'TODO') ||
            a.logs[0]?.logType !== (pending ? 'SUBMIT_VERIFY' : 'REJECT') ||
            a.logs[0].operatorMembershipId === e.membershipId
          )
            continue;
        }
        if (
          ['DUE_SOON', 'REVIEW_DAY', 'OVERDUE_ALERT'].includes(e.scene) &&
          due(a, now) !== e.scene
        )
          continue;
      }
      for (const ops of duties(a, e.scene, e.membershipId)) add(e, stores, ops);
    } else if (e.bizType === 'MEMO_CARD') {
      const c = byCard.get(e.bizId);
      if (!c) continue;
      const store = [c.memo.storeId];
      if (
        e.scene === 'HANDOVER_ASSIGNED' &&
        c.category.code === 'HANDOVER' &&
        c.routingTarget === 'HANDOVER' &&
        c.memo.handoverTargetMembershipId === e.membershipId
      )
        add(e, store, ['memo.handover.read', 'memo.handover.ack'], c.memoId);
      if (
        e.scene === 'FOOD_SAFETY_COMPLAINT' &&
        c.category.code === 'COMPLAINT' &&
        c.riskLevel === 'FOOD_SAFETY_REDLINE'
      )
        add(e, store, ['memo.managed.read'], c.memoId);
      if (e.scene === 'LOSS_FREQ_ALERT' && c.category.code === 'LOSS')
        add(e, store, ['memo.managed.read', 'loss.alert.read'], c.memoId);
    }
  }
  const result = new Map<Event, string | null>();
  if (!requirements.length) return result;
  const allowed = await recipientAccess(
    tx,
    requirements.flatMap((r) => r.stores),
    requirements.map((r) => r.event.membershipId),
    grant,
  );
  for (const { event, stores, ops, memo } of requirements) {
    if (allowed(event, stores, ops)) result.set(event, memo);
  }
  return result;
}
