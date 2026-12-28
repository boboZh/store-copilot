import { ConflictException } from '@nestjs/common';
import type { GrantScope, Prisma, Region, Store } from '@prisma/client';
import { Models } from '../../infra/prisma/prisma.service';
import { ScopePlan, withinRegion } from '../../infra/prisma/store-scope';
import { denied } from './authorization-errors';
import type { Subject } from './store-access.service';

export function regionsWhere(plan: ScopePlan): Prisma.RegionWhereInput {
  if (plan.tenantWide) return {};
  return {
    OR: plan.regionRoots.map((path) => ({
      path: { startsWith: path.endsWith('/') ? path : path + '/' },
    })),
  };
}
function ancestors(path: string) {
  return path.split('/').filter(Boolean);
}

async function affected(tx: Models, branches: Prisma.GrantScopeWhereInput[]) {
  const rows = await tx.memberGrant.findMany({
    where: { status: 'ACTIVE', grantScopes: { some: { OR: [{ kind: 'TENANT' }, ...branches] } } },
    select: { membershipId: true },
    distinct: ['membershipId'],
  });
  return rows.length;
}
export function regionImpact(tx: Models, region: Region) {
  return affected(tx, [
    { regionId: { in: ancestors(region.path) } },
    { region: { path: { startsWith: region.path } } },
    { store: { region: { path: { startsWith: region.path } } } },
  ]);
}
export async function storeImpact(tx: Models, store: Store) {
  const region = await tx.region.findUniqueOrThrow({ where: { id: store.regionId } });
  return affected(tx, [{ storeId: store.id }, { regionId: { in: ancestors(region.path) } }]);
}

type Edge = GrantScope & { region: { path: string } | null };
function covers(edges: Edge[], purpose: string, id: string, path: string) {
  return edges.some(
    (e) =>
      e.purpose === purpose &&
      (e.kind === 'TENANT' || e.storeId === id || (e.region && withinRegion(path, e.region.path))),
  );
}

// No materialized store scopes. Evaluate the old and proposed location against
// the same complete grants, including disabled holders and direct assignments.
export async function moveImpact(
  tx: Models,
  actor: Subject,
  storeId: string,
  destinationId: string,
) {
  const store = await tx.store.findUniqueOrThrow({
    where: { id: storeId },
    include: { region: true },
  });
  const next = await tx.region.findUniqueOrThrow({ where: { id: destinationId } });
  const before = store.region.path,
    after = next.path;
  const grants = await tx.memberGrant.findMany({
    where: {
      status: 'ACTIVE',
      grantScopes: {
        some: {
          OR: [
            { kind: 'TENANT' },
            { storeId },
            { regionId: { in: [...ancestors(before), ...ancestors(after)] } },
          ],
        },
      },
    },
    select: {
      membershipId: true,
      roleId: true,
      grantScopes: { include: { region: { select: { path: true } } } },
    },
  });
  const members = new Set<string>();
  for (const grant of grants) {
    const { grantScopes: edges, membershipId } = grant;
    members.add(membershipId);
    const use = covers(edges, 'USE', storeId, after),
      assign = covers(edges, 'ASSIGN', storeId, after);
    if (assign && !use)
      throw new ConflictException('调区后分配边界将超出使用范围，请先调整相关授权');
    if (actor.grantId !== null) {
      // A move cannot be used to grant delegation or to acquire another role's
      // store coverage. Role definitions remain untouched, even when shared.
      if (assign && !covers(edges, 'ASSIGN', storeId, before)) denied();
      if (membershipId === actor.membershipId && use && !covers(edges, 'USE', storeId, before))
        denied();
    }
  }
  return members.size;
}
