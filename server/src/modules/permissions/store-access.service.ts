import { BusinessAccess, businessAccess } from './business-v2';
import { Injectable, NotFoundException } from '@nestjs/common';
import { requestContext } from '../../common/context/request-context';
import { Models } from '../../infra/prisma/prisma.service';
import { ScopePlan, storeWhere, withinRegion } from '../../infra/prisma/store-scope';
import { Operation, operations } from './catalog';
import { Duty, localCandidates, VerifiedMembers } from './eligibility';
import { changed, denied, outsideScope } from './authorization-errors';

// The IAM adapter supplies these verified values. Only the session row selects a role.
export type Subject = {
  platform?: BusinessAccess;
  tenantId: string;
  accountId: string;
  membershipId: string;
  clientId: string;
  clientType: 'WEB' | 'WECHAT_MINI';
  sessionRef: string;
  roleId: string;
  grantId: string | null;
  contextVersion: bigint;
  productAdmin: boolean;
  adminVersion: bigint;
  membershipVersion: bigint;
};
export type Target = { kind: 'tenant' | 'region' | 'store' | 'resource'; id: string };
export type ResourceEvidence = {
  tenantId: string;
  id: string;
  revision: bigint;
  storeIds: readonly string[];
  permitted: boolean;
  destinationRegionId?: string;
};
// The domain owner loads real sources and evaluates duties/status in this same snapshot.
// Reject resource checks without a resolver.
export type ResourceResolver = (
  tx: Models,
  actor: Subject,
  op: Operation,
  id: string,
  plan: ScopePlan,
) => Promise<ResourceEvidence | null>;
export type CheckedResource = {
  plan: ScopePlan;
  id: string;
  storeIds: readonly string[];
  revision?: bigint;
};

export function entryOperation(op: string, client: Subject['clientType']) {
  const definition = operations.get(op);
  if (!definition || definition.qualification || !definition.clients.some((c) => c === client))
    denied();
  return definition;
}

// Only called after scope rejection. Tenant filtering remains active on the existence check.
export async function rejectStoreAccess(
  tx: Pick<Models, 'store'>,
  ids: readonly string[],
): Promise<never> {
  const unique = [...new Set(ids)];
  const access = businessAccess();
  if (access) {
    if ((await access.db.replicaStores(unique)).length !== unique.length)
      throw new NotFoundException();
    outsideScope();
  }
  if ((await tx.store.count({ where: { id: { in: unique } } })) !== unique.length)
    throw new NotFoundException();
  outsideScope();
}

@Injectable()
export class AuthorizationService {
  private async checkedSession(tx: Models, actor: Subject, op?: Operation) {
    const identity = requestContext.requireMember();
    if (
      actor.tenantId !== requestContext.requireTenant() ||
      actor.accountId !== identity.accountId ||
      actor.membershipId !== identity.membershipId
    )
      changed('SESSION_CHANGED');
    const session = await tx.roleSession.findFirst({
      where: {
        clientId: actor.clientId,
        sessionRef: actor.sessionRef,
        membershipId: actor.membershipId,
      },
      include: {
        tenant: true,
        profile: true,
        role: { include: { rolePermissions: { where: { permissionCode: op } } } },
        grant: {
          include: { grantScopes: { where: { purpose: 'USE' }, include: { region: true } } },
        },
      },
    });
    if (!session || session.closedAt || session.expiresAt.getTime() <= Date.now())
      changed('SESSION_CHANGED');
    const { role, grant, profile, tenant } = session;
    if (
      tenant.seedVersion !== 3 ||
      profile.accessStatus === 'DISABLED' ||
      profile.removedAt ||
      profile.accountId !== actor.accountId
    )
      denied('LOCAL_USER_NOT_AUTHORIZED');
    if (
      actor.membershipVersion < profile.lastMembershipVersion ||
      actor.adminVersion < profile.lastAdminVersion ||
      session.authzVersion !== tenant.version ||
      session.contextVersion !== actor.contextVersion ||
      session.roleId !== actor.roleId ||
      session.grantId !== actor.grantId ||
      !role ||
      role.status !== 'ACTIVE' ||
      role.deletedAt
    )
      changed();
    const admin = role.kind === 'ADMIN';
    if (admin) {
      if (!actor.productAdmin || actor.clientType !== 'WEB' || session.grantId !== null)
        denied('NOT_PRODUCT_ADMIN');
      if (session.adminVersion !== actor.adminVersion) changed();
    } else if (
      !grant ||
      grant.status !== 'ACTIVE' ||
      grant.membershipId !== actor.membershipId ||
      grant.roleId !== role.id
    )
      denied();
    return { role, grant, admin };
  }

  // An active business role is required, but no particular operation or store.
  async miniSubject(tx: Models, actor: Subject) {
    if (actor.clientType !== 'WECHAT_MINI') denied();
    if (actor.platform) return actor.platform.db.verifySnapshot(actor);
    const { role, grant } = await this.checkedSession(tx, actor);
    if (
      !grant?.grantScopes.length ||
      !role.rolePermissions.some((edge) =>
        operations.get(edge.permissionCode)?.clients.some((c) => c === 'WECHAT_MINI'),
      )
    )
      denied();
  }

  async scope(tx: Models, actor: Subject, op: Operation): Promise<ScopePlan> {
    const definition = entryOperation(op, actor.clientType);
    if (actor.platform) return actor.platform.plan(op);
    const { role, grant, admin } = await this.checkedSession(tx, actor, op);
    if (!definition.configurable && !admin) denied('NOT_PRODUCT_ADMIN');
    if (!role.rolePermissions.length) denied();
    const structural =
      op.startsWith('region.') || (op.startsWith('store.') && !op.startsWith('store.default.'));
    const scopes = grant?.grantScopes ?? [];
    const tenantWide = admin || scopes.some((s) => s.kind === 'TENANT');
    if (definition.scopeKind === 'TENANT' && !tenantWide) denied();
    if (definition.scopeKind === 'DELEGATED' && !tenantWide && !scopes.length) denied();
    const regionRoots = scopes.flatMap((s) =>
      s.region && s.region.path.length > 1 && (structural || s.region.status === 'ACTIVE')
        ? [s.region.path]
        : [],
    );
    return {
      tenantId: actor.tenantId,
      membershipId: actor.membershipId,
      roleId: role.id,
      tenantWide,
      structural,
      regionRoots,
      storeIds: scopes.flatMap((s) => (s.storeId ? [s.storeId] : [])),
    };
  }

  private async requireRegion(tx: Models, plan: ScopePlan, id: string) {
    const region = await tx.region.findUnique({ where: { id }, select: { path: true } });
    if (!region) throw new NotFoundException();
    if (!plan.tenantWide && !plan.regionRoots.some((root) => withinRegion(region.path, root)))
      outsideScope();
  }

  private async requireStores(tx: Models, plan: ScopePlan, stores: readonly string[]) {
    const ids = [...new Set(stores)];
    if (!ids.length) denied('BUSINESS_CONDITION_DENIED');
    if (plan.replica) {
      const access = businessAccess();
      if (!access) denied();
      if ((await access.db.replicaStores(ids, plan)).length !== ids.length)
        return rejectStoreAccess(tx, ids);
      return;
    }
    const where = { id: { in: ids } };
    if ((await tx.store.count({ where })) !== ids.length) throw new NotFoundException();
    if ((await tx.store.count({ where: { AND: [where, storeWhere(plan)] } })) !== ids.length)
      outsideScope();
  }

  async require(
    tx: Models,
    actor: Subject,
    op: Operation,
    target: Target,
    resolve?: ResourceResolver,
  ): Promise<CheckedResource> {
    const plan = await this.scope(tx, actor, op);
    const { scopeKind } = entryOperation(op, actor.clientType);
    const { kind, id } = target;
    if (kind === 'tenant' && (scopeKind === 'TENANT' || op === 'region.create')) {
      if (id !== actor.tenantId) throw new NotFoundException();
      if (!plan.tenantWide) denied();
      return { plan, id, storeIds: [] };
    }
    if (kind === 'region' && scopeKind === 'REGION') {
      await this.requireRegion(tx, plan, id);
      return { plan, id, storeIds: [] };
    }
    if (kind === 'store' && scopeKind === 'STORE') {
      await this.requireStores(tx, plan, [id]);
      return { plan, id, storeIds: [id] };
    }
    if (kind !== 'resource' || !resolve || (scopeKind !== 'RESOURCE' && scopeKind !== 'DELEGATED'))
      denied();
    const resource = await resolve(tx, actor, op, id, plan);
    if (!resource || resource.id !== id || resource.tenantId !== actor.tenantId)
      throw new NotFoundException();
    if (scopeKind === 'RESOURCE' || resource.storeIds.length)
      await this.requireStores(tx, plan, resource.storeIds);
    if (op === 'store.move') {
      if (!resource.destinationRegionId || !resource.storeIds.includes(id))
        denied('BUSINESS_CONDITION_DENIED');
      await this.requireRegion(tx, plan, resource.destinationRegionId);
    }
    if (resource.permitted !== true) denied('BUSINESS_CONDITION_DENIED');
    return { plan, id, storeIds: resource.storeIds, revision: resource.revision };
  }

  eligible(tx: Models, people: VerifiedMembers, duty: Duty, stores: readonly string[]) {
    return localCandidates(tx, duty, stores, people);
  }
}
