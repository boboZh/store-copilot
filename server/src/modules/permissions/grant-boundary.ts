import { NotFoundException } from '@nestjs/common';
import type { GrantScope, Prisma } from '@prisma/client';
import type { Models } from '../../infra/prisma/prisma.service';
import { ScopePlan, storeWhere, withinRegion } from '../../infra/prisma/store-scope';
import type { Scope } from '../organization/inputs';
import { denied, outsideScope } from './authorization-errors';
import { liveDelegations } from './delegation';
import type { Subject } from './store-access.service';

export function scopesOf(rows: GrantScope[], purpose: string): Scope[] {
  return rows
    .filter((r) => r.purpose === purpose)
    .map((row) => {
      if (row.regionId) return { kind: 'REGION', region_id: row.regionId };
      if (row.storeId) return { kind: 'STORE', store_id: row.storeId };
      return { kind: 'TENANT' };
    });
}

export function scopeRows(tenantId: string, grantId: string, purpose: string, scopes: Scope[]) {
  return scopes.map((scope) => ({
    tenantId,
    grantId,
    purpose,
    kind: scope.kind,
    regionId: scope.kind === 'REGION' ? scope.region_id : null,
    storeId: scope.kind === 'STORE' ? scope.store_id : null,
  }));
}

export const withGrant = {
  grantScopes: {
    orderBy: [{ purpose: 'asc' }, { kind: 'asc' }, { regionId: 'asc' }, { storeId: 'asc' }],
  },
  profile: true,
} satisfies Prisma.MemberGrantInclude;
export type GrantRow = Prisma.MemberGrantGetPayload<{ include: typeof withGrant }>;

export function grantView(row: GrantRow) {
  return {
    id: row.id,
    membership_id: row.membershipId,
    role_id: row.roleId,
    name: row.profile.nameSnapshot,
    revision: row.revision.toString(),
    use_scopes: scopesOf(row.grantScopes, 'USE'),
    assign_scopes: scopesOf(row.grantScopes, 'ASSIGN'),
  };
}

export async function visibleScopes(
  tx: Models,
  plan: ScopePlan,
): Promise<Prisma.GrantScopeWhereInput> {
  if (plan.tenantWide) return {};
  const regions = await tx.region.findMany({
    where: {
      OR: plan.regionRoots.map((path) => ({
        path: { startsWith: path.endsWith('/') ? path : path + '/' },
      })),
    },
    select: { id: true },
  });
  return {
    OR: [
      { regionId: { in: regions.map((r) => r.id) } },
      { store: storeWhere({ ...plan, structural: true }) },
    ],
  };
}

async function locations(tx: Models, all: Scope[]) {
  const regions = [...new Set(all.flatMap((s) => (s.kind === 'REGION' ? [s.region_id] : [])))];
  const stores = [...new Set(all.flatMap((s) => (s.kind === 'STORE' ? [s.store_id] : [])))];
  const regionRows = await tx.region.findMany({ where: { id: { in: regions } } });
  const storeRows = await tx.store.findMany({
    where: { id: { in: stores } },
    include: { region: true },
  });
  if (regionRows.length !== regions.length || storeRows.length !== stores.length)
    throw new NotFoundException();
  const byRegion = new Map(regionRows.map((r) => [r.id, r]));
  const byStore = new Map(storeRows.map((s) => [s.id, s]));
  function active(scope: Scope) {
    if (scope.kind === 'TENANT') return true;
    if (scope.kind === 'REGION') return byRegion.get(scope.region_id)?.status === 'ACTIVE';
    const store = byStore.get(scope.store_id);
    return store?.status === 'ACTIVE' && store.region.status === 'ACTIVE';
  }
  function covers(boundary: Scope[], target: Scope) {
    return boundary.some((root) => {
      if (root.kind === 'TENANT') return true;
      if (target.kind === 'TENANT') return false;
      if (root.kind === 'STORE')
        return target.kind === 'STORE' && target.store_id === root.store_id;
      const region =
        target.kind === 'REGION'
          ? byRegion.get(target.region_id)
          : byStore.get(target.store_id)?.region;
      return !!region && withinRegion(region.path, byRegion.get(root.region_id)!.path);
    });
  }
  return { active, covers };
}

export type Allocation = {
  membership_id: string;
  role_id: string;
  use_scopes: Scope[];
  assign_scopes?: Scope[];
};
function allocationEdges(actor: Subject) {
  return {
    ...liveDelegations,
    incomingDelegatedRoles: { where: { sourceRoleId: actor.roleId, kind: 'ASSIGN' } },
  } as const;
}
type TargetRole = Prisma.RoleDefinitionGetPayload<{ include: ReturnType<typeof allocationEdges> }>;
function canAssign(actor: Subject, role: TargetRole) {
  return (
    role.kind !== 'ADMIN' &&
    (actor.grantId === null ||
      (!!role.incomingDelegatedRoles.length &&
        !role.outgoingDelegatedPermissions.length &&
        !role.outgoingDelegatedRoles.length))
  );
}

export async function checkAllocation(
  tx: Models,
  actor: Subject,
  input: Allocation,
  old: GrantRow | null,
  revoke = false,
) {
  const role = await tx.roleDefinition.findFirst({
    where: { id: input.role_id, deletedAt: null },
    include: allocationEdges(actor),
  });
  if (!role) throw new NotFoundException();
  if (role.kind === 'ADMIN' || (!revoke && role.status !== 'ACTIVE'))
    denied('BUSINESS_CONDITION_DENIED');
  const before = scopesOf(old?.grantScopes ?? [], 'USE');
  const previousAssign = scopesOf(old?.grantScopes ?? [], 'ASSIGN');
  const use = input.use_scopes;
  const assign = input.assign_scopes ?? previousAssign;
  const own = actor.grantId
    ? await tx.grantScope.findMany({ where: { grantId: actor.grantId } })
    : [];
  if (
    actor.grantId &&
    (!canAssign(actor, role) || previousAssign.length || input.assign_scopes !== undefined)
  )
    denied();
  const { active, covers } = await locations(tx, [
    ...before,
    ...use,
    ...assign,
    ...scopesOf(own, 'USE'),
    ...scopesOf(own, 'ASSIGN'),
  ]);
  if (!revoke && (![...use, ...assign].every(active) || !assign.every((s) => covers(use, s))))
    denied('BUSINESS_CONDITION_DENIED');
  if (actor.grantId) {
    const workspace = scopesOf(own, 'USE').filter(active);
    const boundary = scopesOf(own, 'ASSIGN').filter(active);
    if (![...before, ...use].every((s) => covers(workspace, s) && covers(boundary, s)))
      outsideScope();
    if (input.membership_id === actor.membershipId && !revoke) {
      const effectiveBefore = before.filter(active);
      if (!old || !use.every((s) => covers(effectiveBefore, s))) denied();
    }
  }
  return assign;
}

// Count all persisted scopes without projecting hidden locations into the page.
export async function allocationAccess(
  tx: Models,
  actor: Subject,
  rows: (GrantRow & { _count: { grantScopes: number } })[],
) {
  const actions = new Set(
    (await tx.rolePermission.findMany({ where: { roleId: actor.roleId } })).map(
      (r) => r.permissionCode,
    ),
  );
  const own = actor.grantId
    ? await tx.grantScope.findMany({ where: { grantId: actor.grantId } })
    : [];
  const roles = await tx.roleDefinition.findMany({
    where: {
      deletedAt: null,
      ...(actor.grantId && {
        incomingDelegatedRoles: { some: { sourceRoleId: actor.roleId, kind: 'ASSIGN' } },
      }),
    },
    include: allocationEdges(actor),
    orderBy: { id: 'asc' },
  });
  const targets = roles.filter((r) => canAssign(actor, r));
  const tenant: Scope[] = [{ kind: 'TENANT' }];
  const use = actor.grantId ? scopesOf(own, 'USE') : tenant;
  const assign = actor.grantId ? scopesOf(own, 'ASSIGN') : tenant;
  const { active, covers } = await locations(tx, [
    ...use,
    ...assign,
    ...rows.flatMap((r) => [
      ...scopesOf(r.grantScopes, 'USE'),
      ...scopesOf(r.grantScopes, 'ASSIGN'),
    ]),
  ]);
  const workspace = use.filter(active);
  const delegated = assign.filter(active);
  // Keep explicit ASSIGN choices even under another delegated root. Clients
  // without region.read cannot reconstruct those choices from an ancestor.
  const explicit = delegated.filter((s) => covers(workspace, s));
  // A disabled USE root can leave only a smaller active subtree inside ASSIGN.
  const narrower = workspace.filter((s) => covers(delegated, s) && !covers(explicit, s));
  const boundary = [...explicit, ...narrower];
  const allowed = new Map<string, string[]>();
  for (const row of rows) {
    const role = targets.find((r) => r.id === row.roleId);
    if (!role || row.grantScopes.length !== row._count.grantScopes) continue;
    const before = scopesOf(row.grantScopes, 'USE');
    if (
      actor.grantId &&
      (scopesOf(row.grantScopes, 'ASSIGN').length || !before.every((s) => covers(boundary, s)))
    )
      continue;
    const ops = [];
    if (
      actions.has('grant.update') &&
      (!actor.grantId || row.membershipId !== actor.membershipId || before.some(active)) &&
      role.status === 'ACTIVE' &&
      row.profile.accessStatus === 'ACTIVE' &&
      !row.profile.removedAt
    )
      ops.push('grant.update');
    if (actions.has('grant.revoke')) ops.push('grant.revoke');
    allowed.set(row.id, ops);
  }
  return {
    assignable_role_ids:
      actions.has('grant.create') && boundary.length
        ? targets.filter((r) => r.status === 'ACTIVE').map((r) => r.id)
        : [],
    assign_scopes: actions.has('grant.create') || actions.has('grant.update') ? boundary : [],
    allowed,
  };
}
