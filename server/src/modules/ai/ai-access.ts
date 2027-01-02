import { beginJob, jobAccess } from '../permissions/jobs-v2';
import { HttpException, Injectable } from '@nestjs/common';
import { ActionItemType } from '@prisma/client';
import { requestContext } from '../../common/context/request-context';
import { Models, PrismaService } from '../../infra/prisma/prisma.service';
import { withinRegion } from '../../infra/prisma/store-scope';
import { denied } from '../permissions/authorization-errors';
import { Duty, localCandidates, taskDuties } from '../permissions/eligibility';
import { VerifiedPeople, PeopleCheck } from '../permissions/verified-people';
import type { AiJob } from './ai-queue';
import type { Person } from './ai-context';

export type Round = AiJob & { attempt: number };
export class ObsoleteRound extends Error {}

// Only retry uncertain IAM reads, never a business write or an explicit refusal.
export async function withinBudget<T>(deadline: number, read: () => Promise<T>) {
  let delay = 250;
  for (;;) {
    if (Date.now() >= deadline) throw new Error('批次超时');
    try {
      return await read();
    } catch (e) {
      if (!(e instanceof HttpException) || ![429, 503].includes(e.getStatus())) throw e;
      await new Promise((resolve) =>
        setTimeout(resolve, Math.min(delay, Math.max(0, deadline - Date.now()))),
      );
      delay = Math.min(delay * 2, 5000);
    }
  }
}

async function source(tx: Models, job: Round) {
  if (requestContext.requireTenant() !== job.tenantId) throw new Error('AI 任务租户不符');
  const where = { id: job.sourceId, aiRetryCount: job.retryCount, aiAttemptCount: job.attempt };
  const row =
    job.stream === 'A'
      ? await tx.voiceMemo.findFirst({ where: { ...where, aiStatus: 'PENDING' } })
      : await tx.inspectionSession.findFirst({ where: { ...where, aiStatus: 'PROCESSING' } });
  if (!row) throw new ObsoleteRound();
  return row;
}

async function authority(tx: Models, job: Round) {
  const row = await source(tx, job);
  const memo = 'creatorMembershipId' in row;
  const owner = memo ? row.creatorMembershipId : row.supervisorMembershipId;
  const create = memo ? 'memo.create' : 'inspection.create';
  const retry = memo ? 'memo.ai.retry' : 'inspection.ai.retry';
  if (row.aiActorMembershipId !== owner || row.aiOperation !== (job.retryCount ? retry : create))
    denied();
  const current = jobAccess();
  if (current) {
    const required = [
      ...new Set([
        create,
        row.aiOperation,
        ...(!memo && job.retryCount ? ['inspection.read'] : []),
      ]),
    ];
    const ops = await current.authority(
      row,
      required,
      memo ? [] : ['inspection.confirm', 'inspection.evaluate'],
    );
    if (
      !(await tx.businessProfile.findFirst({
        where: {
          membershipId: owner,
          accountId: row.aiActorAccountId,
          accessStatus: { not: 'DISABLED' },
          removedAt: null,
        },
      }))
    )
      denied();
    return { row, ops, owner };
  }
  const grant = await tx.memberGrant.findFirst({
    where: {
      id: row.aiGrantId,
      roleId: row.aiRoleId,
      membershipId: owner,
      status: 'ACTIVE',
      profile: {
        accountId: row.aiActorAccountId,
        removedAt: null,
        accessStatus: { not: 'DISABLED' },
      },
      tenant: { seedVersion: 3 },
      role: { status: 'ACTIVE', deletedAt: null, kind: { not: 'ADMIN' } },
    },
    include: {
      role: { include: { rolePermissions: true } },
      grantScopes: { where: { purpose: 'USE' }, include: { region: true } },
    },
  });
  if (!grant) denied();
  const ops = new Set(grant.role.rolePermissions.map((p) => p.permissionCode));
  if (
    !ops.has(create) ||
    !ops.has(row.aiOperation) ||
    (!memo && job.retryCount && !ops.has('inspection.read'))
  )
    denied();
  const store = await tx.store.findFirst({
    where: { id: row.storeId, status: 'ACTIVE', region: { status: 'ACTIVE' } },
    include: { region: true },
  });
  if (
    !store ||
    !grant.grantScopes.some(
      (s) =>
        s.kind === 'TENANT' ||
        s.storeId === row.storeId ||
        (s.region?.status === 'ACTIVE' &&
          s.region.path.length > 1 &&
          withinRegion(store.region.path, s.region.path)),
    )
  )
    denied();
  return { row, ops, owner };
}
type Access = Awaited<ReturnType<typeof authority>>;

async function candidates(tx: Models, access: Access, check?: PeopleCheck) {
  const { row, ops } = access;
  const result = new Map<string, { execute: ActionItemType[]; evaluate: boolean }>();
  const verified = check && { tenantId: row.tenantId, members: check.members };
  async function add(duty: Duty, type?: ActionItemType) {
    for (const { membershipId } of await localCandidates(tx, duty, [row.storeId], verified)) {
      const person = result.get(membershipId) ?? { execute: [], evaluate: false };
      if (type) person.execute.push(type);
      else person.evaluate = true;
      result.set(membershipId, person);
    }
  }
  if ('submittedByMembershipId' in row) {
    if (ops.has('inspection.confirm')) {
      for (const type of Object.values(ActionItemType))
        await add(
          type === 'SOP_SUGGESTION'
            ? taskDuties[type].INSPECTION.execute
            : taskDuties[type].execute,
          type,
        );
    }
    if (ops.has('inspection.evaluate')) await add(['inspection.target.eligible']);
  }
  return result;
}

@Injectable()
export class AiAccess {
  constructor(
    private readonly db: PrismaService,
    private readonly people: VerifiedPeople,
  ) {}

  // No session reconstruction. Verify only the original grant and the relations needed at this step.
  async prepare(job: Round, ids?: string[]) {
    const policy = await beginJob(this.db, 'AI');
    const profiles = await this.db.$transaction(
      async (tx) => {
        const access = await authority(tx, job);
        const selected = new Set(ids ?? (await candidates(tx, access)).keys());
        selected.add(access.owner);
        const { row } = access;
        if (ids && 'handoverTargetMembershipId' in row && row.handoverTargetMembershipId)
          selected.add(row.handoverTargetMembershipId);
        return tx.businessProfile.findMany({ where: { membershipId: { in: [...selected] } } });
      },
      { isolationLevel: 'RepeatableRead' },
    );
    const check = await this.people.check(profiles);
    if (policy && ids) {
      const access = await authority(this.db, job);
      await candidates(this.db, access, check);
      const { row } = access;
      if ('handoverTargetMembershipId' in row) {
        if (row.handoverTargetMembershipId) {
          await localCandidates(
            this.db,
            ['memo.handover.read', 'memo.handover.ack'],
            [row.storeId],
            { tenantId: job.tenantId, members: check.members },
          );
          await localCandidates(
            this.db,
            ['notification.read', 'memo.handover.read', 'memo.handover.ack'],
            [row.storeId],
            undefined,
            [row.handoverTargetMembershipId],
          );
        }
      }
    }
    return check;
  }

  async current(tx: Models, job: Round, check: PeopleCheck) {
    await this.people.current(tx, check);
    const access = await authority(tx, job);
    const actor = check.members.get(access.owner);
    if (
      !actor ||
      actor.accountId !== access.row.aiActorAccountId ||
      actor.accountStatus !== 'ACTIVE' ||
      actor.membershipStatus !== 'ACTIVE'
    )
      denied();
    return access;
  }

  async roster(job: Round) {
    const check = await this.prepare(job);
    return this.db.$transaction(
      async (tx) => {
        const access = await this.current(tx, job, check);
        const { row } = access;
        const people = new Map<string, Person>();
        if ('submittedByMembershipId' in row) {
          const roster = await candidates(tx, access, check);
          let i = 0;
          for (const [membershipId, duties] of roster) {
            const ref = membershipId === row.submittedByMembershipId ? 'S1' : 'U' + ++i;
            people.set(ref, {
              membershipId,
              name: check.members.get(membershipId)!.displayName,
              ...duties,
            });
          }
          if (!people.has('S1'))
            people.set('S1', {
              membershipId: row.submittedByMembershipId,
              name: row.submittedByNameSnapshot,
              execute: [],
              evaluate: false,
            });
        }
        return people;
      },
      { isolationLevel: 'RepeatableRead' },
    );
  }

  async lock(tx: Models, job: Round, check: PeopleCheck) {
    await this.db.lockTenantAuthz('share');
    await this.db.lockProfiles([...check.members.keys()]);
    const access = await this.current(tx, job, check);
    const { row } = access;
    const locked = jobAccess()
      ? await this.db.lockBusinessStore(row.storeId)
      : await tx.store.updateMany({
          where: { id: row.storeId, status: 'ACTIVE' },
          data: { status: 'ACTIVE' },
        });
    if (!locked.count) denied();
    const roster = await candidates(tx, access, check);
    const recipient = 'handoverTargetMembershipId' in row && row.handoverTargetMembershipId;
    if (recipient) {
      const eligible = await localCandidates(
        tx,
        ['memo.handover.read', 'memo.handover.ack'],
        [row.storeId],
        { tenantId: job.tenantId, members: check.members },
      );
      if (eligible.some((p) => p.membershipId === recipient))
        return { roster, recipient: check.members.get(recipient) };
    }
    return { roster, recipient: undefined };
  }
}
