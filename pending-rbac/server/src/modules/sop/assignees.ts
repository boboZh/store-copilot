import { ActionItem } from '@prisma/client';
import { PrismaService } from '../../infra/prisma/prisma.service';
import { supervisorGrantsByStore } from '../transfers/transfer-people.service';
import { sourceStores } from './scope';

// Intersect with existing candidates. A local position cannot stand in for a
// supervisor role, even if the same account still has old scope rows.
export async function eligibleSupervisors(
  db: PrismaService,
  rows: Pick<ActionItem, 'storeId' | 'sopSnapshot'>[],
) {
  const required = new Set(rows.flatMap((r) => [...sourceStores(r)]));
  const stores = await db.store.findMany({
    where: { id: { in: [...required] }, status: 'ACTIVE', region: { status: 'ACTIVE' } },
    select: { id: true, region: { select: { path: true } } },
  });
  if (!required.size || stores.length !== required.size) return new Set<string>();
  const grants = await supervisorGrantsByStore(
    db,
    new Map(stores.map((s) => [s.id, s.region.path])),
  );
  const common = [...grants.get(stores[0].id)!].filter((id) =>
    stores.every((s) => grants.get(s.id)!.has(id)),
  );
  const roles = await db.userStoreRole.findMany({
    where: {
      userId: { in: common },
      roleCode: 'SUPERVISOR',
      status: 'ACTIVE',
      store: { status: 'ACTIVE', region: { status: 'ACTIVE' } },
    },
    select: { userId: true },
  });
  return new Set(roles.map((r) => r.userId));
}
