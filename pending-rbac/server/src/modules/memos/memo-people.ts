import { PrismaService } from '../../infra/prisma/prisma.service';
import { supervisorGrantsByStore } from '../transfers/transfer-people.service';
import type { Person } from '../transfers/transfer-inputs';

async function rosters(db: PrismaService, ids: string[]) {
  const stores = await db.store.findMany({
    where: { id: { in: ids }, status: 'ACTIVE', region: { status: 'ACTIVE' } },
    select: { id: true, region: { select: { path: true } } },
  });
  const paths = new Map(stores.map((store) => [store.id, store.region.path]));
  const grants = await supervisorGrantsByStore(db, paths);
  const users = new Set<string>();
  for (const supervisors of grants.values()) for (const id of supervisors) users.add(id);
  const rows = await db.userStoreRole.findMany({
    where: {
      status: 'ACTIVE',
      store: { status: 'ACTIVE', region: { status: 'ACTIVE' } },
      OR: [
        { roleCode: 'MANAGER', storeId: { in: [...paths.keys()] } },
        { roleCode: 'SUPERVISOR', userId: { in: [...users] } },
      ],
    },
    select: { userId: true, userNameSnapshot: true, roleCode: true, storeId: true },
    orderBy: [{ userId: 'asc' }, { createdAt: 'desc' }, { id: 'asc' }],
  });
  const managers = new Map<string, Person>();
  const unique = new Map<string, Person>();
  for (const row of rows) {
    const person = { userId: row.userId, name: row.userNameSnapshot };
    if (row.roleCode === 'MANAGER') managers.set(row.storeId, person);
    else if (!unique.has(row.userId)) unique.set(row.userId, person);
  }
  return { managers, grants, unique };
}

export async function assignableStores(db: PrismaService, ids: Set<string>) {
  if (!ids.size) return new Set<string>();
  const { managers, grants, unique } = await rosters(db, [...ids]);
  const available = new Set(managers.keys());
  for (const [storeId, users] of grants) {
    if ([...users].some((user) => unique.has(user))) available.add(storeId);
  }
  return available;
}

export async function memoPeople(db: PrismaService, storeId: string) {
  const { managers, unique } = await rosters(db, [storeId]);
  const manager = managers.get(storeId);
  const supervisors = [...unique.values()];
  const reviewer = supervisors[0] ?? manager;
  const assignees: Person[] = manager ? [manager] : [];
  if (reviewer && manager?.userId !== reviewer.userId) assignees.push(reviewer);
  return { supervisors, assignees, reviewer, manager };
}

export function convertible(code: string) {
  return ['PREP', 'COMPLAINT', 'EQUIPMENT'].includes(code);
}
