import { Injectable } from '@nestjs/common';
import { ActionItemType } from '@prisma/client';
import { requestContext } from '../../common/context/request-context';
import { Models, PrismaService } from '../../infra/prisma/prisma.service';
import { currentPermissions, inspectionReadable } from '../permissions/candidate-source';
import { AuthorizationService } from '../permissions/store-access.service';
import { candidateChanged, StoreDefaults } from '../organization/defaults';
import { denied, outsideScope } from '../permissions/authorization-errors';
import { localCandidates, Duty } from '../permissions/eligibility';
import { PeopleCheck, VerifiedPeople } from '../permissions/verified-people';
import { Operation } from '../permissions/catalog';

export const reads = ['inspection.read', 'inspection.received.read'] as const;
const targetDuty = ['inspection.target.eligible'] as const;
export async function validatePeople(
  tx: Models,
  store: string,
  check: PeopleCheck,
  ids: string[],
  duty: Duty = targetDuty,
) {
  if (!ids.length) return [];
  const rows = await localCandidates(tx, duty, [store], {
    tenantId: requestContext.requireTenant(),
    members: check.members,
  });
  const valid = new Set(rows.map((r) => r.membershipId));
  return ids.map((id) => {
    const person = check.members.get(id);
    if (!valid.has(id) || !person) candidateChanged();
    return { membershipId: id, accountId: person.accountId, nameSnapshot: person.displayName };
  });
}

@Injectable()
export class InspectionAccess {
  constructor(
    private readonly db: PrismaService,
    private readonly auth: AuthorizationService,
    private readonly defaults: StoreDefaults,
    private readonly verified: VerifiedPeople,
  ) {}
  async storePermissions() {
    const has = await currentPermissions(this.db, 'inspection.read');
    const op = reads.find(has);
    if (!op) denied();
    const plan = await this.auth.scope(this.db, requestContext.requireSubject(), op);
    const allowed = new Set(await this.db.scopedStoreIds(plan));
    return { allowed, supervised: has('inspection.read') ? allowed : new Set<string>(), has };
  }
  async owned(id: string, op?: Operation) {
    const { allowed, has } = await this.storePermissions();
    if (op && !has(op)) denied();
    const row = await this.db.inspectionSession.findFirstOrThrow({ where: { id } });
    if (!allowed.has(row.storeId)) outsideScope();
    if (!(await inspectionReadable(this.db, row, has))) denied('BUSINESS_CONDITION_DENIED');
    return row;
  }
  async people(id: string, type?: ActionItemType) {
    const op = type ? 'inspection.confirm' : 'inspection.evaluate';
    const snapshot = async (tx: Models) => {
      const row = await this.owned(id, op);
      const evaluate = (await currentPermissions(tx))('inspection.evaluate');
      const targets = evaluate ? await localCandidates(tx, targetDuty, [row.storeId]) : [];
      return { row, targets: targets.map((t) => t.membershipId) };
    };
    const before = await this.db.$transaction(
      async (tx) => {
        const { row, targets } = await snapshot(tx);
        const profiles = await tx.businessProfile.findMany({
          where: { membershipId: { in: targets } },
        });
        return { row, targets, profiles };
      },
      { isolationLevel: 'RepeatableRead' },
    );
    const options = type
      ? await this.defaults.candidates(before.row.storeId, {
          purpose: 'INSPECTION',
          source_id: id,
          action_type: type,
        })
      : { assignees: [], reviewers: [] };
    const check = await this.verified.check(before.profiles);
    return this.db.$transaction(
      async (tx) => {
        const now = await snapshot(tx);
        if (
          now.row.revision !== before.row.revision ||
          now.targets.join() !== before.targets.join()
        )
          candidateChanged();
        await this.verified.current(tx, check);
        if (!now.targets.length) return { ...options, targets: [] };
        const valid = await localCandidates(tx, targetDuty, [now.row.storeId], {
          tenantId: now.row.tenantId,
          members: check.members,
        });
        return {
          ...options,
          targets: valid.map((p) => ({
            membership_id: p.membershipId,
            name: check.members.get(p.membershipId)!.displayName,
          })),
        };
      },
      { isolationLevel: 'RepeatableRead' },
    );
  }
}
