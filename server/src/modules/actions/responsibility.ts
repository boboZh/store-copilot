import type { ActionItemType } from '@prisma/client';
import { requestContext } from '../../common/context/request-context';
import { Models } from '../../infra/prisma/prisma.service';
import { candidateChanged } from '../organization/defaults';
import { currentPermissions } from '../permissions/candidate-source';
import { Duty, localCandidates, taskDuties } from '../permissions/eligibility';
import { PeopleCheck, receiving, VerifiedPeople } from '../permissions/verified-people';
import type { Creation } from './confirmation-input';

export type ProposedTask = {
  action_type: ActionItemType;
  title: string;
  description: string;
  deadline_at: Date | null;
  source_ids: string[];
  assignee_membership_id: string;
  reviewer_membership_id: string;
};
export type Responsibility = ReturnType<typeof snapshot>;
function snapshot(
  creator: { membershipId: string; accountId: string; nameSnapshot: string },
  assignee: { membershipId: string; accountId: string; displayName: string },
  reviewer: typeof assignee,
) {
  return {
    creatorMembershipId: creator.membershipId,
    creatorAccountId: creator.accountId,
    creatorNameSnapshot: creator.nameSnapshot,
    assigneeMembershipId: assignee.membershipId,
    assigneeAccountId: assignee.accountId,
    assigneeNameSnapshot: assignee.displayName,
    reviewerMembershipId: reviewer.membershipId,
    reviewerAccountId: reviewer.accountId,
    reviewerNameSnapshot: reviewer.displayName,
  };
}

// All duties on a single inspection share a store. Promoted SOP tasks require every source.
export async function resolveResponsibilities(
  tx: Models,
  people: VerifiedPeople,
  check: PeopleCheck,
  operation: Creation,
  stores: string[],
  items: ProposedTask[],
) {
  const actor = requestContext.requireSubject();
  const profiles = await people.current(tx, check);
  const creator = await tx.businessProfile.findFirstOrThrow({
    where: { membershipId: actor.membershipId },
  });
  const has = await currentPermissions(tx);
  const qualified = new Map<Duty, Set<string>>();
  async function requireDuty(id: string, duty: Duty, current = false) {
    const member = check.members.get(id),
      profile = profiles.get(id);
    if (!member || !profile || !receiving(profile, member)) candidateChanged();
    const ops = 'source' in duty ? duty.operations : duty;
    if (current && (id !== actor.membershipId || !ops.every(has))) candidateChanged();
    if (!qualified.has(duty)) {
      const rows = await localCandidates(tx, duty, stores, {
        tenantId: actor.tenantId,
        members: check.members,
      });
      qualified.set(duty, new Set(rows.map((r) => r.membershipId)));
    }
    if (!qualified.get(duty)!.has(id)) candidateChanged();
    return member;
  }
  const result: Responsibility[] = [];
  const readOnly: Duty = ['action.read'];
  for (const item of items) {
    const { action_type: type, assignee_membership_id: a, reviewer_membership_id: r } = item;
    const promoted = operation === 'sop.promote';
    const duties =
      type === 'SOP_SUGGESTION'
        ? taskDuties.SOP_SUGGESTION[promoted ? 'PROMOTED' : 'INSPECTION']
        : taskDuties[type];
    const review = 'review' in duties ? duties.review : promoted ? duties.poolReview : readOnly;
    const fixedReview =
      promoted ||
      operation === 'action.plan.create' ||
      (operation === 'inspection.confirm' && type !== 'COMPLIANCE_FIX');
    const assignee = await requireDuty(a, duties.execute, promoted);
    if (
      actor.platform &&
      !promoted &&
      !actor.platform.db.holdingLocks &&
      (operation === 'inspection.confirm' ||
        operation === 'memo.convert' ||
        operation === 'action.plan.create')
    ) {
      const execute = 'source' in duties.execute ? duties.execute.operations : duties.execute;
      await localCandidates(tx, ['notification.read', ...execute], stores, undefined, [a]);
    }
    const reviewer = await requireDuty(r, review, fixedReview);
    result.push(snapshot(creator, assignee, reviewer));
  }
  return result;
}
