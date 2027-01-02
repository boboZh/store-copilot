import { randomBytes } from 'node:crypto';
import { Injectable, NotFoundException } from '@nestjs/common';
import { requestContext } from '../../common/context/request-context';
import { BusinessException } from '../../common/exceptions/business.exception';
import { ErrorCode } from '../../common/exceptions/error-code.enum';
import { Models, PrismaService } from '../../infra/prisma/prisma.service';
import { RedisService } from '../../infra/redis/redis.service';
import { ProtectedTransactions } from '../organization/write-transaction';
import { candidateChanged } from '../organization/defaults';
import { PeopleCheck, receiving, VerifiedPeople } from '../permissions/verified-people';
import { Kind, openStatuses, Person, Scope, stale } from './transfer-inputs';
import { lockWorkStore } from './work-store-lock';
import { assertBatch, batch, Batch, candidates, Entry } from './transfer-batch';

type Preview = { scope: Scope; work: Batch };
type Commit = {
  kind: Kind;
  version: string;
  targetMembershipId: string;
  ids?: string[];
  sourceMembershipId?: string;
  storeId?: string;
};
function previewKey(version: string) {
  const a = requestContext.requireSubject();
  return [
    'handover',
    a.membershipId,
    a.clientId,
    a.sessionRef,
    a.roleId,
    a.contextVersion,
    version,
  ].join(':');
}
function cacheFailure(): never {
  throw new BusinessException(
    ErrorCode.EXTERNAL_SERVICE_ERROR,
    '交接预览暂不可用，请稍后重新预览',
    503,
    { reason: 'AUTH_STATE_UNAVAILABLE' },
  );
}
function resource(storeId: string, stores: string[]) {
  return {
    target: { kind: 'resource' as const, id: storeId },
    resolve: async () => ({
      id: storeId,
      tenantId: requestContext.requireTenant(),
      revision: 0n,
      storeIds: stores,
      permitted: true,
    }),
  };
}
@Injectable()
export class TransfersService {
  constructor(
    private readonly db: PrismaService,
    private readonly cache: RedisService,
    private readonly transactions: ProtectedTransactions,
    private readonly people: VerifiedPeople,
  ) {}
  private async precheck(scope: Scope, work: Batch, target?: string) {
    const op = target ? 'handover.submit' : 'handover.preview';
    const before = await this.transactions.read(
      { op, ...resource(scope.storeId, work.stores) },
      async (tx) => {
        const current = await batch(tx, scope);
        assertBatch(work, current);
        const ids = await candidates(tx, scope, current, target);
        if (target && !ids.length) {
          if (!(await tx.businessProfile.findFirst({ where: { membershipId: target } })))
            throw new NotFoundException();
          candidateChanged();
        }
        const verifyIds = ids.length
          ? [...new Set([...ids, ...(current.evaluationTargets ?? [])])]
          : [];
        const profiles = await tx.businessProfile.findMany({
          where: { membershipId: { in: verifyIds } },
        });
        return { ids, profiles };
      },
    );
    const check = await this.people.check(before.profiles);
    if (target && requestContext.requireSubject().platform)
      await this.eligible(this.db, scope, work, { ids: before.ids, check }, target);
    return { ids: before.ids, check };
  }
  private async eligible(
    tx: Models,
    scope: Scope,
    work: Batch,
    pre: { ids: string[]; check: PeopleCheck },
    target?: string,
  ) {
    const profiles = await this.people.current(tx, pre.check);
    // Never treat an evaluated person as a recipient merely because they were
    // verified in the same IAM request. Intersect edit permission on one grant.
    const needsEdit =
      pre.ids.length > 0 &&
      work.evaluationTargets?.some((id) => {
        const profile = profiles.get(id);
        const member = pre.check.members.get(id);
        if (!profile || !member) candidateChanged();
        return !receiving(profile, member);
      });
    const required: Batch = needsEdit
      ? { ...work, operations: [...work.operations, 'inspection.card.update'] }
      : work;
    const ids = await candidates(tx, scope, required, target);
    if (ids.some((id) => !pre.ids.includes(id))) candidateChanged();
    return ids.flatMap((membershipId) => {
      const member = pre.check.members.get(membershipId)!;
      const profile = profiles.get(membershipId)!;
      return receiving(profile, member)
        ? [{ membershipId, accountId: member.accountId, name: member.displayName }]
        : [];
    });
  }
  async preview(scope: Scope, withOptions = false) {
    const { storeId } = scope;
    const op = 'handover.preview';
    const work = await this.transactions.read({ op, ...resource(storeId, [storeId]) }, (tx) =>
      batch(tx, scope),
    );
    const pre = withOptions && work.entries.length ? await this.precheck(scope, work) : null;
    const options = await this.transactions.read(
      { op, ...resource(storeId, work.stores) },
      async (tx) => {
        assertBatch(work, await batch(tx, scope));
        if (!pre) return [];
        const rows = await this.eligible(tx, scope, work, pre);
        return rows.map(({ membershipId, name }) => ({ membershipId, name }));
      },
    );
    const version = randomBytes(32).toString('base64url');
    if (work.entries.length)
      await this.cache.setJson(previewKey(version), { scope, work }, 300).catch(cacheFailure);
    return { ids: work.entries.map((e) => e.id), options, version };
  }
  async commit(input: Commit) {
    if (!/^[\w-]{43}$/.test(input.version)) stale();
    const key = previewKey(input.version);
    const saved = await this.cache.getJson<Preview>(key).catch(cacheFailure);
    if (!saved?.work.entries.length) stale();
    const { scope, work } = saved;
    if (input.kind !== scope.kind) stale();
    if (input.ids) {
      const ids = new Set(input.ids);
      if (
        ids.size !== work.entries.length ||
        input.ids.length !== ids.size ||
        work.entries.some((e) => !ids.has(e.id))
      )
        stale();
    } else if (
      input.sourceMembershipId !== scope.sourceMembershipId ||
      input.storeId !== scope.storeId
    )
      stale();
    const targetId = input.targetMembershipId;
    let pre: Awaited<ReturnType<TransfersService['precheck']>>;
    await this.transactions.write(
      {
        op: 'handover.submit',
        ...resource(scope.storeId, work.stores),
        relatedMembershipIds: [
          scope.sourceMembershipId,
          targetId,
          ...(work.evaluationTargets ?? []),
        ],
        requestedMembershipId: targetId,
        prepare: async () => {
          pre = await this.precheck(scope, work, targetId);
        },
      },
      async (tx) => {
        for (const id of work.stores) await lockWorkStore(this.db, id);
        const current = await batch(tx, scope);
        assertBatch(work, current);
        const [target] = await this.eligible(tx, scope, current, pre, targetId);
        const member = pre.check.members.get(targetId);
        if (!target || !member) candidateChanged();
        const { membershipId, accountId } = requestContext.requireSubject();
        const { nameSnapshot: name } = await tx.businessProfile.findFirstOrThrow({
          where: { membershipId },
        });
        await moveWork(tx, scope, current.entries, target, { membershipId, accountId, name });
        if ((await this.cache.del(key).catch(cacheFailure)) !== 1) stale();
        return {
          id: scope.storeId,
          count: 1,
          affectedMembers: 2,
          targetMembershipId: targetId,
          verifiedTarget: {
            membershipVersion: member.membershipVersion,
            adminVersion: member.adminVersion,
            source: 'IAM',
          },
          before: { membershipId: scope.sourceMembershipId },
          after: { membershipId: targetId },
        };
      },
    );
    return { transferred: work.entries.length };
  }
}
export async function moveWork(
  tx: Models,
  scope: Scope,
  entries: Entry[],
  target: Person,
  operator: Person,
) {
  for (let i = 0; i < entries.length; i += 200)
    await moveBatch(tx, scope, entries.slice(i, i + 200), target, operator);
}
async function moveBatch(
  tx: Models,
  scope: Scope,
  entries: Entry[],
  target: Person,
  operator: Person,
) {
  const { storeId, kind, sourceMembershipId: source } = scope;
  const tenantId = requestContext.requireTenant();
  const where = {
    storeId,
    OR: entries.map(({ id, revision }) => ({ id, revision: BigInt(revision) })),
  };
  const metadata = (entry: Entry) => ({
    storeId,
    kind,
    from: { membershipId: source, accountId: entry.accountId, name: entry.name },
    to: target,
    operator,
    previousRevision: entry.revision,
    previousStatus: entry.status,
    requestId: requestContext.getRequestId(),
  });
  if (kind === 'PENDING_INSPECTION') {
    const moved = await tx.inspectionSession.updateMany({
      where: { ...where, aiStatus: 'PENDING_CONFIRM', supervisorMembershipId: source },
      data: {
        supervisorMembershipId: target.membershipId,
        supervisorAccountId: target.accountId,
        supervisorNameSnapshot: target.name,
      },
    });
    if (moved.count !== entries.length) stale();
    await tx.systemAuditLog.createMany({
      data: entries.map((entry) => ({
        tenantId,
        operatorMembershipId: operator.membershipId,
        operatorAccountId: operator.accountId,
        operatorNameSnapshot: operator.name,
        roleId: requestContext.requireSubject().roleId,
        contextVersion: requestContext.requireSubject().contextVersion,
        targetMembershipId: target.membershipId,
        requestId: requestContext.getRequestId(),
        resourceType: 'INSPECTION_SESSION',
        resourceId: entry.id,
        action: 'TRANSFER',
        metadata: metadata(entry),
      })),
    });
    return;
  }
  const assignee = kind === 'ASSIGNEE';
  const moved = await tx.actionItem.updateMany({
    where: {
      ...where,
      status: { in: openStatuses },
      ...(assignee ? { assigneeMembershipId: source } : { reviewerMembershipId: source }),
    },
    data: assignee
      ? {
          assigneeMembershipId: target.membershipId,
          assigneeAccountId: target.accountId,
          assigneeNameSnapshot: target.name,
        }
      : {
          reviewerMembershipId: target.membershipId,
          reviewerAccountId: target.accountId,
          reviewerNameSnapshot: target.name,
        },
  });
  if (moved.count !== entries.length) stale();
  await tx.actionItemLog.createMany({
    data: entries.map((entry) => ({
      tenantId,
      actionItemId: entry.id,
      logType: 'TRANSFER' as const,
      operatorMembershipId: operator.membershipId,
      operatorAccountId: operator.accountId,
      operatorNameSnapshot: operator.name,
      contentText: assignee ? '执行职责交接' : '复核职责交接',
      meta: metadata(entry),
    })),
  });
}
