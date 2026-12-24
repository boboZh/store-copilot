import { Injectable } from '@nestjs/common';
import { Role } from '@prisma/client';
import { PrismaService } from '../../infra/prisma/prisma.service';
import { MemberQuery, openStatuses, Person, Scope } from './transfer-inputs';

export interface MemberRow extends Person {
  storeId: string;
  storeName: string;
  roles: Role[];
  assigneeCount: number;
  reviewerCount: number;
  pendingInspectionCount: number;
}

export async function supervisorGrantsByStore(db: PrismaService, paths: Map<string, string>) {
  // Include both forms of each complete ancestor segment, with and without a trailing slash.
  const ancestors = new Map<string, Set<string>>();
  for (const [storeId, path] of paths) {
    for (let i = 1; i <= path.length; i++) {
      if (i !== path.length && path[i] !== '/' && path[i - 1] !== '/') continue;
      const ancestor = path.slice(0, i);
      const stores = ancestors.get(ancestor) ?? new Set<string>();
      stores.add(storeId);
      ancestors.set(ancestor, stores);
    }
  }
  const regions = await db.region.findMany({
    where: { status: 'ACTIVE', path: { in: [...ancestors.keys()] } },
    select: { id: true, path: true },
  });
  const byRegion = new Map(regions.map((region) => [region.id, ancestors.get(region.path)]));
  const grants = await db.supervisorScope.findMany({
    where: {
      OR: [
        { scopeType: 'STORE', scopeId: { in: [...paths.keys()] } },
        { scopeType: 'REGION', scopeId: { in: [...byRegion.keys()] } },
      ],
    },
    select: { userId: true, scopeType: true, scopeId: true },
  });
  const byStore = new Map([...paths.keys()].map((id) => [id, new Set<string>()]));
  for (const grant of grants) {
    const ids = grant.scopeType === 'STORE' ? [grant.scopeId] : byRegion.get(grant.scopeId);
    for (const id of ids ?? []) byStore.get(id)?.add(grant.userId);
  }
  return byStore;
}

export async function supervisorGrants(db: PrismaService, storeId: string, storePath: string) {
  const grants = await supervisorGrantsByStore(db, new Map([[storeId, storePath]]));
  return [...grants.get(storeId)!];
}

@Injectable()
export class TransferPeople {
  constructor(private readonly db: PrismaService) {}

  // Resolve current authority independently of the source's former assignments.
  async candidates(scope: Scope, storePath: string) {
    const localRole = scope.kind === 'ASSIGNEE' ? 'MANAGER' : 'DIRECTOR';
    const supervisors = await supervisorGrants(this.db, scope.storeId, storePath);
    const bindings = await this.db.userStoreRole.findMany({
      where: {
        status: 'ACTIVE',
        store: { status: 'ACTIVE', region: { status: 'ACTIVE' } },
        userId: { not: scope.source },
        OR: [
          { roleCode: localRole, storeId: scope.storeId },
          { roleCode: 'SUPERVISOR', userId: { in: supervisors } },
        ],
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
      select: { userId: true, userNameSnapshot: true },
    });
    const options = new Map<string, Person>();
    for (const binding of bindings) {
      if (!options.has(binding.userId))
        options.set(binding.userId, { userId: binding.userId, name: binding.userNameSnapshot });
    }
    return [...options.values()];
  }

  async members(query: MemberQuery) {
    return this.db.$transaction(() => this.memberRows(query), { isolationLevel: 'RepeatableRead' });
  }

  // Count each duty independently, including when the same person holds both.
  // A live role name takes precedence over the most recent work snapshot.
  private async memberRows(query: MemberQuery) {
    const stores = await this.db.store.findMany({
      where: { id: query.storeId, status: 'ACTIVE', region: { status: 'ACTIVE' } },
      select: { id: true, name: true },
    });
    const names = new Map(stores.map((store) => [store.id, store.name]));
    const storeId = { in: [...names.keys()] };
    const rows = new Map<string, MemberRow>();
    const lastSeen = new Map<string, number>();
    function row(storeId: string, userId: string, name: string, createdAt: Date) {
      const key = storeId + ':' + userId;
      const existing = rows.get(key);
      if (existing) {
        if (!existing.roles.length && createdAt.getTime() > (lastSeen.get(key) ?? 0)) {
          existing.name = name;
          lastSeen.set(key, createdAt.getTime());
        }
        return existing;
      }
      const item: MemberRow = {
        storeId,
        storeName: names.get(storeId)!,
        userId,
        name,
        roles: [],
        assigneeCount: 0,
        reviewerCount: 0,
        pendingInspectionCount: 0,
      };
      rows.set(key, item);
      lastSeen.set(key, createdAt.getTime());
      return item;
    }
    const bindings = await this.db.userStoreRole.findMany({
      where: { storeId, status: 'ACTIVE' },
      select: {
        userId: true,
        userNameSnapshot: true,
        roleCode: true,
        storeId: true,
        createdAt: true,
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
    });
    for (const b of bindings)
      row(b.storeId, b.userId, b.userNameSnapshot, b.createdAt).roles.push(b.roleCode);
    const open = { storeId, status: { in: openStatuses } };
    const assignees = await this.db.actionItem.groupBy({
      by: ['storeId', 'assigneeUserId', 'assigneeNameSnapshot'],
      where: open,
      _count: true,
      _max: { createdAt: true },
    });
    for (const a of assignees)
      row(a.storeId, a.assigneeUserId, a.assigneeNameSnapshot, a._max.createdAt!).assigneeCount +=
        a._count;
    const reviewers = await this.db.actionItem.groupBy({
      by: ['storeId', 'reviewerUserId', 'reviewerNameSnapshot'],
      where: open,
      _count: true,
      _max: { createdAt: true },
    });
    for (const r of reviewers)
      row(r.storeId, r.reviewerUserId, r.reviewerNameSnapshot, r._max.createdAt!).reviewerCount +=
        r._count;
    const sessions = await this.db.inspectionSession.groupBy({
      by: ['storeId', 'supervisorUserId', 'supervisorNameSnapshot'],
      where: { storeId, aiStatus: 'PENDING_CONFIRM' },
      _count: true,
      _max: { createdAt: true },
    });
    for (const s of sessions)
      row(
        s.storeId,
        s.supervisorUserId,
        s.supervisorNameSnapshot,
        s._max.createdAt!,
      ).pendingInspectionCount += s._count;
    const items = [...rows.values()].filter((item) => {
      if (
        query.pendingOnly === 'true' &&
        !item.assigneeCount &&
        !item.reviewerCount &&
        !item.pendingInspectionCount
      )
        return false;
      return (
        !query.keyword ||
        item.name.includes(query.keyword) ||
        item.storeName.includes(query.keyword)
      );
    });
    return { items };
  }
}
