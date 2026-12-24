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

@Injectable()
export class TransferPeople {
  constructor(private readonly db: PrismaService) {}

  // Resolve current authority independently of the source's former assignments.
  async candidates(scope: Scope, storePath: string) {
    const localRole = scope.kind === 'ASSIGNEE' ? 'MANAGER' : 'DIRECTOR';
    const grants = await this.db.supervisorScope.findMany({
      where: { OR: [{ scopeType: 'STORE', scopeId: scope.storeId }, { scopeType: 'REGION' }] },
      select: { userId: true, scopeType: true, scopeId: true },
    });
    const regions = await this.db.region.findMany({
      where: {
        status: 'ACTIVE',
        id: { in: grants.filter((g) => g.scopeType === 'REGION').map((g) => g.scopeId) },
      },
      select: { id: true, path: true },
    });
    const ancestors = new Set(
      regions
        .filter((region) => {
          const path = region.path;
          return (
            path &&
            (storePath === path || storePath.startsWith(path.endsWith('/') ? path : path + '/'))
          );
        })
        .map((region) => region.id),
    );
    const supervisors = grants
      .filter((g) => g.scopeType === 'STORE' || ancestors.has(g.scopeId))
      .map((g) => g.userId);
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
