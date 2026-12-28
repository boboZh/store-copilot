import { BadRequestException, NotFoundException } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import type { Models } from '../../infra/prisma/prisma.service';
import { ScopePlan, withinRegion } from '../../infra/prisma/store-scope';
import { BusinessException } from '../../common/exceptions/business.exception';
import { denied } from './authorization-errors';
import { operations } from './catalog';
import { Subject } from './store-access.service';

export function visibleRoles(actor: Subject): Prisma.RoleDefinitionWhereInput {
  return {
    deletedAt: null,
    ...(actor.grantId !== null && {
      OR: [
        { kind: 'PRESET' },
        { incomingDelegatedRoles: { some: { sourceRoleId: actor.roleId } } },
      ],
    }),
  };
}

export const liveDelegations = {
  outgoingDelegatedRoles: {
    where: { targetRole: { deletedAt: null } },
    select: { kind: true, targetRoleId: true },
    orderBy: { targetRoleId: 'asc' },
  },
  outgoingDelegatedPermissions: {
    select: { permissionCode: true },
    orderBy: { permissionCode: 'asc' },
  },
} as const;

export async function grantable(tx: Models, actor: Subject, codes: string[]) {
  for (const code of codes) {
    const op = operations.get(code);
    if (!op) throw new BadRequestException('未知操作权限');
    if (!op.configurable) denied('NOT_PRODUCT_ADMIN');
  }
  if (actor.grantId === null || !codes.length) return;
  const count = await tx.delegatedPermission.count({
    where: { sourceRoleId: actor.roleId, permissionCode: { in: codes } },
  });
  if (count !== codes.length) denied();
}

export const impactRelations = {
  ...liveDelegations,
  rolePermissions: { orderBy: { permissionCode: 'asc' }, select: { permissionCode: true } },
  incomingDelegatedRoles: {
    where: { sourceRole: { deletedAt: null } },
    select: { kind: true, sourceRoleId: true },
  },
  memberGrants: {
    where: { status: 'ACTIVE' },
    select: {
      membershipId: true,
      grantScopes: {
        include: {
          region: { select: { path: true, _count: { select: { children: true } } } },
          store: { select: { regionId: true, region: { select: { path: true } } } },
        },
      },
    },
  },
} as const;

export async function roleImpact(tx: Models, id: string) {
  const role = await tx.roleDefinition.findFirst({
    where: { id, deletedAt: null },
    include: impactRelations,
  });
  if (!role) throw new NotFoundException();
  if (role.kind !== 'CUSTOM') denied('BUSINESS_CONDITION_DENIED');
  return role;
}

type Impact = Awaited<ReturnType<typeof roleImpact>>;
export function blockers(role: Impact, actor: Subject) {
  const incoming = role.incomingDelegatedRoles.filter(
    (edge) =>
      !(actor.grantId !== null && edge.kind === 'MANAGE' && edge.sourceRoleId === actor.roleId),
  );
  return [
    ...(role.memberGrants.length ? ['成员授权'] : []),
    ...(incoming.some((edge) => edge.kind === 'ASSIGN') ? ['可分配角色'] : []),
    ...(incoming.some((edge) => edge.kind === 'MANAGE') ? ['可管理角色'] : []),
    ...(role.outgoingDelegatedRoles.length || role.outgoingDelegatedPermissions.length
      ? ['对外委派']
      : []),
  ];
}

// A temporarily inactive holder or branch can become active again. Inspect the
// entire persisted footprint, independent of which sessions are currently open.
export function checkImpact(actor: Subject, plan: ScopePlan, role: Impact, changesPower: boolean) {
  if (actor.grantId === null) return;
  if (
    !role.incomingDelegatedRoles.some((e) => e.sourceRoleId === actor.roleId && e.kind === 'MANAGE')
  )
    denied();
  if (
    changesPower &&
    (role.outgoingDelegatedRoles.length || role.outgoingDelegatedPermissions.length)
  )
    denied();
  const regions = new Set<string>();
  for (const grant of role.memberGrants) {
    if (grant.membershipId === actor.membershipId || !grant.grantScopes.length) denied();
    for (const scope of grant.grantScopes) {
      if (changesPower && scope.purpose === 'ASSIGN') denied();
      if (scope.region && scope.regionId) {
        // Region grants expand to all descendants, even those without a store yet.
        if (scope.region._count.children) denied();
        regions.add(scope.regionId);
      } else if (scope.store && scope.storeId) {
        regions.add(scope.store.regionId);
        if (plan.storeIds.includes(scope.storeId)) continue;
      } else denied();
      const path = scope.region?.path ?? scope.store?.region.path;
      if (!path || !(plan.tenantWide || plan.regionRoots.some((root) => withinRegion(path, root))))
        denied();
    }
  }
  if (regions.size > 1) denied();
}

export async function roleAccess(tx: Models, actor: Subject) {
  const permissions = await tx.rolePermission.findMany({ where: { roleId: actor.roleId } });
  const actions = new Set(permissions.map((p) => p.permissionCode));
  const codes =
    actor.grantId === null
      ? [...operations.values()].filter((op) => op.configurable).map((op) => op.code)
      : (await tx.delegatedPermission.findMany({ where: { sourceRoleId: actor.roleId } }))
          .map((p) => p.permissionCode)
          .filter((code) => operations.get(code)?.configurable);
  return { actions, grantable: new Set(codes.sort()) };
}

export function roleActions(
  actor: Subject,
  plan: ScopePlan,
  role: Impact,
  { actions, grantable }: Awaited<ReturnType<typeof roleAccess>>,
) {
  if (role.kind === 'ADMIN') return [];
  const allowed: string[] = [];
  const complete = role.rolePermissions.every((p) => grantable.has(p.permissionCode));
  const managed =
    actor.grantId === null ||
    role.incomingDelegatedRoles.some((e) => e.kind === 'MANAGE' && e.sourceRoleId === actor.roleId);
  if (actions.has('role.copy') && complete && (role.kind === 'PRESET' || managed))
    allowed.push('role.copy');
  if (role.kind !== 'CUSTOM' || !managed) return allowed;
  if (actor.grantId === null && actions.has('delegation.update')) allowed.push('delegation.update');
  try {
    checkImpact(actor, plan, role, false);
    if (actions.has('role.update')) allowed.push('role.update');
    if (actions.has('role.delete') && !blockers(role, actor).length) allowed.push('role.delete');
    checkImpact(actor, plan, role, true);
    if (complete && actions.has('role.disable')) allowed.push('role.disable');
    if (grantable.size && actions.has('role.permissions.update'))
      allowed.push('role.permissions.update');
  } catch (err) {
    if (!(err instanceof BusinessException && err.getStatus() === 403)) throw err;
  }
  return allowed;
}
