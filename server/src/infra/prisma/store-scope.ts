import { Prisma } from '@prisma/client';

// The same server-built scope is used for Prisma reads and the fixed SQL alias s.
export type ScopePlan = {
  replica?: ReturnType<typeof import('./v2-scope').storeSet>;
  tenantId: string;
  membershipId: string;
  roleId: string;
  tenantWide: boolean;
  structural: boolean;
  regionRoots: string[];
  storeIds: string[];
};

export function withinRegion(path: string, root: string) {
  return path === root || path.startsWith(root.endsWith('/') ? root : root + '/');
}

function prefix(root: string) {
  return root.endsWith('/') ? root : root + '/';
}

export function storeWhere(plan: ScopePlan): Prisma.StoreWhereInput {
  if (plan.replica) throw new Error('V2 must query the directory replica');
  return {
    tenantId: plan.tenantId,
    ...(!plan.structural && { status: 'ACTIVE', region: { status: 'ACTIVE' } }),
    ...(!plan.tenantWide && {
      OR: [
        { id: { in: plan.storeIds } },
        ...plan.regionRoots.map((root) => ({
          region: {
            OR: [{ path: root }, { path: { startsWith: prefix(root).replace(/[\\%_]/g, '\\$&') } }],
          },
        })),
      ],
    }),
  };
}

export function storeSql(plan: ScopePlan): Prisma.Sql {
  const roots = plan.regionRoots.map(
    (root) => Prisma.sql`(r.path=${root} OR starts_with(r.path, ${prefix(root)}))`,
  );
  const coverage = plan.tenantWide
    ? Prisma.empty
    : Prisma.sql`AND (
    s.id=ANY(${plan.storeIds}::uuid[])
    ${roots.length ? Prisma.sql`OR ${Prisma.join(roots, ' OR ')}` : Prisma.empty}
  )`;
  return Prisma.sql`s.tenant_id=${plan.tenantId} AND EXISTS (
    SELECT FROM regions r WHERE r.tenant_id=s.tenant_id AND r.id=s.region_id
    ${plan.structural ? Prisma.empty : Prisma.sql`AND s.status='ACTIVE' AND r.status='ACTIVE'`}
    ${coverage}
  )`;
}
