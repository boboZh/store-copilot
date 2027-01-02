import type { ScopePlan } from '../../infra/prisma/store-scope';
import { beginManagementAudit } from './management-audit';
import { createHash } from 'node:crypto';
import {
  BadRequestException,
  ConflictException,
  HttpException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { requestContext } from '../../common/context/request-context';
import { isTransactionConflict } from '../../common/exceptions/transaction-conflict';
import { BusinessException } from '../../common/exceptions/business.exception';
import { Models, PrismaService } from '../../infra/prisma/prisma.service';
import { changed, denied } from '../permissions/authorization-errors';
import { Operation, operations } from '../permissions/catalog';
import {
  AuthorizationService,
  CheckedResource,
  ResourceResolver,
  Subject,
  Target,
} from '../permissions/store-access.service';

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const keyed = new Set<Operation>(['role.create', 'role.copy', 'grant.create']);
const compareRevision = new Set<Operation>([
  'role.copy',
  'role.update',
  'role.disable',
  'role.delete',
  'role.permissions.update',
  'delegation.update',
  'grant.update',
  'grant.revoke',
  'store.default.update',
  'departure.complete',
]);
const exclusive = new Set<Operation>([
  ...keyed,
  'role.update',
  'role.disable',
  'role.delete',
  'role.permissions.update',
  'delegation.update',
  'grant.update',
  'grant.revoke',
  'region.create',
  'region.status',
  'region.delete',
  'store.create',
  'store.status',
  'store.move',
  'departure.start',
  'departure.complete',
]);

type ProtectedTarget = { op: Operation; target: Target; resolve?: ResourceResolver };
export type WriteCommand = ProtectedTarget & {
  relatedMembershipIds?: readonly string[];
  requestedMembershipId?: string;
  // Run any remote target checks before opening the transaction, but keep
  // permission failures inside the same denial audit boundary.
  prepare?: () => Promise<void>;
  ifMatch?: string;
  // For tenant-wide commands, target identifies
  // the tenant; the role, departure or dictionary resource is resolved separately under that lock.
  tenantResourceId?: string;
  loadRevision?: (tx: Models, checked: CheckedResource) => Promise<bigint>;
  idempotencyKey?: string;
  // Validated, normalized business DTO only. Never store it in the audit log.
  payload?: Prisma.InputJsonObject;
  canReplay?: (tx: Models, id: string) => Promise<boolean>;
};

type Snapshot = {
  revision?: bigint;
  status?: 'ACTIVE' | 'DISABLED' | 'REVOKED' | 'OPEN' | 'DONE';
  permissions?: readonly Operation[];
  scopeIds?: readonly string[];
  membershipId?: string;
};
type IamVersions = Pick<Subject, 'membershipVersion' | 'adminVersion'>;

function versions(person: IamVersions) {
  return {
    membership_version: person.membershipVersion.toString(),
    admin_version: person.adminVersion.toString(),
  };
}

type Mutation = {
  verifiedTarget?: IamVersions & { source: 'IAM' | 'LOCAL_REMOVED' };
  id: string;
  count: number;
  before?: Snapshot;
  after?: Snapshot;
  targetMembershipId?: string;
  // Organization and default-duty writes must supply the domain impact count,
  // including an explicit zero when no membership is affected.
  affectedMembers?: number;
};

function snapshot(data?: Snapshot) {
  if (!data) return null;
  return {
    revision: data.revision?.toString() ?? null,
    status: data.status ?? null,
    permissions: data.permissions?.filter((code) => operations.has(code)) ?? [],
    scopeIds: data.scopeIds?.filter((id) => uuid.test(id)) ?? [],
    membershipId: data.membershipId && uuid.test(data.membershipId) ? data.membershipId : null,
  };
}

function fingerprint(command: WriteCommand, actor: Subject) {
  const { op, target, ifMatch, payload } = command;
  const json = JSON.stringify(
    { op, target, roleId: actor.roleId, ifMatch, payload },
    (_, value: unknown) => {
      if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
      return Object.fromEntries(
        Object.keys(value)
          .sort()
          .map((k) => [k, (value as Record<string, unknown>)[k]]),
      );
    },
  );
  return createHash('sha256').update(json).digest('hex');
}

async function operator(tx: Models, actor: Subject) {
  const { tenantId, membershipId, accountId } = actor;
  const profile = await tx.businessProfile.findFirstOrThrow({
    where: { membershipId, accountId },
    select: { nameSnapshot: true },
  });
  return {
    tenantId,
    operatorMembershipId: membershipId,
    operatorAccountId: accountId,
    operatorNameSnapshot: profile.nameSnapshot,
    requestId: requestContext.getRequestId(),
    roleId: actor.roleId,
    contextVersion: actor.contextVersion,
  };
}

function denialReason(error: HttpException) {
  const response = error.getResponse();
  const details =
    error instanceof BusinessException
      ? error.details
      : typeof response === 'object' && 'details' in response
        ? response.details
        : undefined;
  if (details && typeof details === 'object' && 'reason' in details) {
    switch (details.reason) {
      case 'NOT_PRODUCT_ADMIN':
      case 'LOCAL_USER_NOT_AUTHORIZED':
      case 'BUSINESS_CONDITION_DENIED':
      case 'PRODUCT_NOT_SUBSCRIBED':
        return details.reason;
    }
  }
  return error instanceof BusinessException && error.code === 20001
    ? 'STORE_SCOPE_DENIED'
    : 'PERMISSION_DENIED';
}

@Injectable()
export class ProtectedTransactions {
  constructor(
    private readonly db: PrismaService,
    private readonly auth: AuthorizationService,
  ) {}

  // Guard checks admission only. Resource reads and writes must check again in their own snapshot.
  async checkEntry(op: Operation, method: string, id?: string, membershipId?: string) {
    const actor = requestContext.requireSubject();
    try {
      if (actor.platform) return await actor.platform.enter(op);
      await this.db.$transaction((tx) => this.auth.scope(tx, actor, op), {
        isolationLevel: 'RepeatableRead',
      });
    } catch (error) {
      if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(method))
        await this.recordDenial(error, actor, op, id, membershipId);
      throw error;
    }
  }

  // Collection predicates apply the same plan before pagination.
  readScope<T>(op: Operation, work: (tx: Models, plan: ScopePlan) => Promise<T>) {
    const actor = requestContext.requireSubject();
    return this.db.$transaction(async (tx) => work(tx, await this.auth.scope(tx, actor, op)), {
      isolationLevel: 'RepeatableRead',
    });
  }

  read<T>(
    { op, target, resolve }: ProtectedTarget,
    work: (tx: Models, checked: CheckedResource) => Promise<T>,
  ) {
    const actor = requestContext.requireSubject();
    return this.db.$transaction(
      async (tx) => {
        const checked = await this.auth.require(tx, actor, op, target, resolve);
        return work(tx, checked);
      },
      { isolationLevel: 'RepeatableRead' },
    );
  }

  private async recordDenial(
    error: unknown,
    actor: Subject,
    op: Operation,
    id?: string,
    membershipId?: string,
  ) {
    if (
      !(error instanceof HttpException) ||
      error.getStatus() !== 403 ||
      !operations.get(op)?.clients.some((client) => client === 'WEB')
    )
      return;
    // This transaction starts only after rollback. No raw DTO, exception text or key is copied.
    await this.db.$transaction(async (tx) => {
      // A requested membership may not have a local profile. Only link a
      // known tenant profile, but retain the requested UUID for investigation.
      const requested =
        ['grant.create', 'departure.start', 'departure.complete', 'handover.submit'].includes(op) &&
        membershipId &&
        uuid.test(membershipId)
          ? membershipId
          : null;
      const target = requested
        ? await tx.businessProfile.findFirst({
            where: { membershipId: requested },
            select: { membershipId: true },
          })
        : null;
      await tx.systemAuditLog.create({
        data: {
          ...(await operator(tx, actor)),
          action: op,
          resourceType: op.split('.')[0].toUpperCase(),
          resourceId: typeof id === 'string' && uuid.test(id) ? id : null,
          targetMembershipId: target?.membershipId,
          metadata: {
            result: 'DENIED',
            reason: denialReason(error),
            ...(requested && { requested_membership_id: requested }),
          },
        },
      });
    });
  }

  async write(
    command: WriteCommand,
    work: (tx: Models, checked: CheckedResource) => Promise<Mutation>,
  ) {
    const actor = requestContext.requireSubject();
    const { op, target, resolve, ifMatch, idempotencyKey: key } = command;
    const changesScope = exclusive.has(op);
    const departure = op === 'departure.start' || op === 'departure.complete';
    const tenantResource = op === 'delegation.update' || op === 'departure.complete';
    try {
      if (op.endsWith('.read') || op.endsWith('.preview') || !operations.has(op)) denied();
      if (keyed.has(op) && (!key || !uuid.test(key) || !command.payload || !command.canReplay))
        throw new BadRequestException('缺少有效的幂等请求信息');
      if (compareRevision.has(op) && (!ifMatch || !/^"[0-9]+"$/.test(ifMatch)))
        throw new BadRequestException('需要带引号的 If-Match 版本');
      await command.prepare?.();
      if (actor.platform) {
        const checked = await this.read(command, async (_tx, resource) => resource);
        await actor.platform.write(op, checked.storeIds);
      }
      const hash = keyed.has(op) ? fingerprint(command, actor) : null;
      return await this.db.$transaction(
        async (tx) => {
          const control = await this.db.lockTenantAuthz(changesScope ? 'update' : 'share');
          const member = await this.db.lockRoleSession(actor.clientId, actor.sessionRef);
          if (member !== actor.membershipId) changed('SESSION_CHANGED');
          if (op === 'departure.complete' && command.relatedMembershipIds?.length) {
            await this.db.lockOpenRoleSessions(command.relatedMembershipIds);
          }
          await this.db.lockProfiles([actor.membershipId, ...(command.relatedMembershipIds ?? [])]);
          let checked = await this.auth.require(tx, actor, op, target, resolve);
          // A matching receipt is a read after reauthorization. Only a new copy
          // needs the source revision to still match the original If-Match.
          if (hash) {
            const previous = await tx.systemAuditLog.findFirst({
              where: { operatorMembershipId: actor.membershipId, action: op, idempotencyKey: key },
              select: { resourceId: true, metadata: true },
            });
            if (previous) {
              const meta = previous.metadata as Prisma.JsonObject | null;
              if (meta?.request_hash !== hash) changed('REVISION_CONFLICT');
              if (!previous.resourceId || !(await command.canReplay!(tx, previous.resourceId)))
                throw new NotFoundException();
              return { id: previous.resourceId, replayed: true };
            }
          }
          if (compareRevision.has(op) && !tenantResource) {
            const revision = checked.revision ?? (await command.loadRevision?.(tx, checked));
            if (revision === undefined || revision !== BigInt(ifMatch!.slice(1, -1)))
              changed('REVISION_CONFLICT');
          }
          const resourceId =
            tenantResource || op === 'tag.update' || op === 'tag.status' || op === 'keyword.promote'
              ? command.tenantResourceId
              : checked.id;
          if (!resourceId || (tenantResource && !uuid.test(resourceId)))
            throw new BadRequestException('需要有效的管理目标');
          const management = await beginManagementAudit(tx, op, resourceId);
          if (tenantResource) {
            if (management?.revision !== BigInt(ifMatch!.slice(1, -1)))
              changed('REVISION_CONFLICT');
            checked = { ...checked, id: resourceId, revision: management.revision };
          }
          const identity = await operator(tx, actor);
          const result = await work(tx, checked);
          if (result.count !== 1) changed('REVISION_CONFLICT');
          if (!uuid.test(result.id)) throw new Error('缺少审计目标');
          const audit = await management?.finish(result.id);
          const affectedMembers = result.affectedMembers ?? audit?.affectedMembers;
          if (
            audit &&
            (affectedMembers === undefined ||
              !Number.isSafeInteger(affectedMembers) ||
              affectedMembers < 0)
          )
            throw new Error('缺少有效的审计影响人数');
          const version = changesScope
            ? (
                await tx.tenantAuthz.update({
                  where: { tenantId: actor.tenantId },
                  data: { version: { increment: 1 } },
                })
              ).version
            : control.version;
          await tx.systemAuditLog.create({
            data: {
              ...identity,
              action: op,
              resourceType: op.split('.')[0].toUpperCase(),
              resourceId: result.id,
              targetMembershipId: audit?.membershipId ?? result.targetMembershipId,
              idempotencyKey: hash ? key : null,
              metadata: {
                result: 'SUCCESS',
                ...(actor.platform && {
                  org_authz_version: actor.platform.id.org_authz_version,
                  authz_version: actor.platform.id.authz_version,
                  store_ids: [...checked.storeIds],
                }),
                ...(result.verifiedTarget && {
                  iam_versions: {
                    operator: versions(actor),
                    target: {
                      ...versions(result.verifiedTarget),
                      source: result.verifiedTarget.source,
                    },
                  },
                }),
                request_hash: hash,
                before: audit ? audit.before : snapshot(result.before),
                after: audit ? audit.after : snapshot(result.after),
                affected_members: affectedMembers ?? 0,
                previous_authz_version: control.version.toString(),
                authz_version: version.toString(),
              },
            },
          });
          return { id: result.id, replayed: false };
        },
        { isolationLevel: departure ? 'ReadCommitted' : 'Serializable', timeout: 15000 },
      );
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError) {
        if (isTransactionConflict(error)) changed('REVISION_CONFLICT');
        if (error.code === 'P2003') throw new ConflictException('数据仍被引用或关联已变更');
      }
      const deniedId = command.tenantResourceId ?? target.id;
      const requested =
        op === 'handover.submit'
          ? command.requestedMembershipId
          : command.relatedMembershipIds?.[0];
      await this.recordDenial(error, actor, op, deniedId, requested);
      throw error;
    }
  }
}
