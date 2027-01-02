import { businessAccess } from '../permissions/business-v2';
import { NotFoundException } from '@nestjs/common';
import { Models } from '../../infra/prisma/prisma.service';
import { verifiedSources } from '../actions/action-sources';
import { denied } from '../permissions/authorization-errors';
import { Operation } from '../permissions/catalog';
import { Duty, localCandidates, taskDuties } from '../permissions/eligibility';
import { openStatuses, Scope, stale } from './transfer-inputs';

export type Entry = {
  id: string;
  revision: string;
  status: string;
  name: string;
  accountId: string;
};
export type Batch = {
  entries: Entry[];
  stores: string[];
  operations: Operation[];
  // Only needed when confirmation still depends on the saved targets being eligible.
  evaluationTargets?: string[];
};
export const taskFields = {
  id: true,
  storeId: true,
  actionType: true,
  sourceType: true,
  sourceId: true,
  sopSnapshot: true,
  assigneeMembershipId: true,
  assigneeNameSnapshot: true,
  reviewerMembershipId: true,
  reviewerNameSnapshot: true,
} as const;

export async function batch(tx: Models, scope: Scope): Promise<Batch> {
  const { sourceMembershipId, storeId, kind } = scope;
  const platform = businessAccess();
  if (platform?.self && platform.id.membership_id !== sourceMembershipId) denied();
  if (
    !(await tx.businessProfile.findFirst({
      where: { membershipId: sourceMembershipId },
      select: { membershipId: true },
    }))
  )
    throw new NotFoundException();
  if (kind === 'PENDING_INSPECTION') {
    const rows = await tx.inspectionSession.findMany({
      where: { storeId, supervisorMembershipId: sourceMembershipId, aiStatus: 'PENDING_CONFIRM' },
      orderBy: { id: 'asc' },
      select: {
        id: true,
        revision: true,
        aiStatus: true,
        supervisorNameSnapshot: true,
        supervisorAccountId: true,
        cards: {
          where: { cardStatus: { not: 'DISCARDED' } },
          select: {
            generateAction: true,
            suggestedActionType: true,
            deadlineAt: true,
            targets: { select: { membershipId: true } },
          },
        },
      },
    });
    const ops = new Set<Operation>(['handover.inspection.receive', 'inspection.confirm']);
    const evaluated = new Set<string>();
    for (const row of rows)
      for (const card of row.cards) {
        for (const target of card.targets) evaluated.add(target.membershipId);
        // For non-rectification dispatch the new owner is also the fixed reviewer.
        const type = card.suggestedActionType;
        if (!card.generateAction || !type || type === 'COMPLIANCE_FIX') continue;
        if (type === 'ACTION_PLAN' && !card.deadlineAt) ops.add('inspection.card.update');
        ops.add('action.read');
        if (type !== 'SOP_SUGGESTION') for (const op of taskDuties[type].review) ops.add(op);
      }
    // Confirmation rechecks every evaluation. If any is already invalid, only
    // someone who can correct the card can take over, even for archive-only cards.
    if (evaluated.size) ops.add('inspection.evaluate');
    let evaluationTargets: string[] = [];
    if (evaluated.size && !ops.has('inspection.card.update')) {
      const ids = [...evaluated].sort();
      const eligible = await localCandidates(
        tx,
        ['inspection.target.eligible'],
        [storeId],
        undefined,
        ids,
      );
      if (eligible.length === ids.length) evaluationTargets = ids;
      else ops.add('inspection.card.update');
    }
    return {
      stores: [storeId],
      evaluationTargets,
      operations: [...ops].sort(),
      entries: rows.map((r) => ({
        id: r.id,
        status: r.aiStatus,
        revision: r.revision.toString(),
        name: r.supervisorNameSnapshot,
        accountId: r.supervisorAccountId,
      })),
    };
  }
  const execute = kind === 'ASSIGNEE';
  const tasks = await tx.actionItem.findMany({
    where: {
      storeId,
      status: { in: openStatuses },
      ...(execute
        ? { assigneeMembershipId: sourceMembershipId }
        : { reviewerMembershipId: sourceMembershipId }),
    },
    orderBy: { id: 'asc' },
    select: {
      ...taskFields,
      status: true,
      revision: true,
      assigneeAccountId: true,
      reviewerAccountId: true,
    },
  });
  const sources = await verifiedSources(tx, tasks);
  const stores = new Set([storeId]);
  const ops = new Set<Operation>([
    execute ? 'handover.assignee.receive' : 'handover.reviewer.receive',
  ]);
  const entries = tasks.map((t) => {
    const ids = sources.get(t.id);
    if (!ids) denied('BUSINESS_CONDITION_DENIED');
    for (const id of ids) stores.add(id);
    if (t.actionType === 'SOP_SUGGESTION') {
      const duty = taskDuties.SOP_SUGGESTION[t.sopSnapshot === null ? 'INSPECTION' : 'PROMOTED'];
      for (const op of (execute ? duty.executeHandover : duty.reviewHandover).operations)
        ops.add(op);
    } else {
      for (const op of taskDuties[t.actionType][execute ? 'execute' : 'review']) ops.add(op);
    }
    return {
      id: t.id,
      status: t.status,
      revision: t.revision.toString(),
      name: execute ? t.assigneeNameSnapshot : t.reviewerNameSnapshot,
      accountId: execute ? t.assigneeAccountId : t.reviewerAccountId,
    };
  });
  return { stores: [...stores].sort(), operations: [...ops].sort(), entries };
}

// Intersect the whole batch before localCandidates deduplicates memberships.
// A received-read grant will have proof from this transaction's TRANSFER.
export async function candidates(tx: Models, scope: Scope, b: Batch, target?: string) {
  if (!b.entries.length) return [];
  const ids = new Set<string>();
  const duties: Duty[] =
    scope.kind === 'PENDING_INSPECTION'
      ? [
          ['inspection.read', ...b.operations],
          ['inspection.received.read', ...b.operations],
        ]
      : [['action.read', ...b.operations.filter((op) => op !== 'action.read')]];
  for (const duty of duties) {
    for (const p of await localCandidates(
      tx,
      duty,
      b.stores,
      undefined,
      target ? [target] : undefined,
    )) {
      if (p.membershipId !== scope.sourceMembershipId) ids.add(p.membershipId);
    }
  }
  return [...ids].sort();
}
export function assertBatch(previous: Batch, current: Batch) {
  if (JSON.stringify(previous) !== JSON.stringify(current)) stale();
}
