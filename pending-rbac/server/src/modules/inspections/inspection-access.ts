import { ForbiddenException, Injectable } from '@nestjs/common';
import { requestContext } from '../../common/context/request-context';
import { PrismaService } from '../../infra/prisma/prisma.service';
import { StoreAccessService } from '../permissions/store-access.service';
import { memoPeople } from '../memos/memo-people';

export async function inspectionTargets(db: Pick<PrismaService, 'userStoreRole'>, storeId: string) {
  const rows = await db.userStoreRole.findMany({
    where: {
      storeId,
      status: 'ACTIVE',
      roleCode: { in: ['MANAGER', 'STAFF', 'PART_TIME'] },
      store: { status: 'ACTIVE', region: { status: 'ACTIVE' } },
    },
    select: { userId: true, userNameSnapshot: true },
    orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
  });
  const people = new Map<string, string>();
  for (const row of rows) if (!people.has(row.userId)) people.set(row.userId, row.userNameSnapshot);
  return people;
}

@Injectable()
export class InspectionAccess {
  constructor(
    private readonly db: PrismaService,
    private readonly access: StoreAccessService,
  ) {}
  async storePermissions() {
    const { supervised, bindings } = await this.access.current();
    const allowed = new Set(supervised);
    for (const role of bindings) if (role.roleCode === 'DIRECTOR') allowed.add(role.storeId);
    if (!allowed.size) throw new ForbiddenException('无巡查权限');
    return { allowed, supervised };
  }

  async owned(id: string) {
    const row = await this.db.inspectionSession.findFirstOrThrow({ where: { id } });
    const { allowed, supervised } = await this.storePermissions();
    const userId = requestContext.requireUser();
    if (row.supervisorUserId !== userId || !allowed.has(row.storeId))
      throw new ForbiddenException('仅有权限的当前负责人可操作');
    if (supervised.has(row.storeId)) return row;

    // A former supervisor can receive their own submission back as a director.
    // Match the same transfer receipt as the list and summary in reportPageIds.
    const received = await this.db.systemAuditLog.findFirst({
      where: {
        resourceType: 'INSPECTION_SESSION',
        resourceId: row.id,
        action: 'TRANSFER',
        AND: [
          { metadata: { path: ['kind'], equals: 'PENDING_INSPECTION' } },
          { metadata: { path: ['storeId'], equals: row.storeId } },
          { metadata: { path: ['to', 'userId'], equals: userId } },
        ],
      },
      select: { id: true },
    });
    if (!received) throw new ForbiddenException('仅有权限的当前负责人可操作');
    return row;
  }

  async floor(storeId: string) {
    const people = await inspectionTargets(this.db, storeId);
    return [...people].map(([user_id, name]) => ({ user_id, name }));
  }

  async roster(storeId: string) {
    const targets = await this.floor(storeId);
    const { supervisors, manager } = await memoPeople(this.db, storeId);
    const assignees = [...targets];
    for (const { userId, name } of supervisors)
      if (!targets.some((p) => p.user_id === userId)) assignees.push({ user_id: userId, name });

    const self = supervisors.find((p) => p.userId === requestContext.requireUser());
    return {
      assignees,
      targets,
      managerUserId: manager?.userId,
      default_assignee_user_id: manager?.userId ?? self?.userId ?? null,
    };
  }

  people(id: string) {
    return this.db.$transaction(
      async () => {
        const { storeId } = await this.owned(id);
        const { assignees, targets, default_assignee_user_id } = await this.roster(storeId);
        return { assignees, targets, default_assignee_user_id };
      },
      { isolationLevel: 'RepeatableRead' },
    );
  }

  handover(storeId: string) {
    return this.db.$transaction(
      async () => {
        await this.access.requireStore(storeId, 'A');
        return this.floor(storeId);
      },
      { isolationLevel: 'RepeatableRead' },
    );
  }
}
