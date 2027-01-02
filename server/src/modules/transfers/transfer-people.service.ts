import { Controller, Get, Injectable, Query, UseGuards } from '@nestjs/common';
import { businessAccess } from '../permissions/business-v2';
import { memberQuery } from './transfer-inputs';
import { OperationGuard, RequireOperation } from '../permissions/operation.guard';
import { fail } from '../../infra/base-platform/runtime-v2';
import { storeWhere, withinRegion } from '../../infra/prisma/store-scope';
import { verifiedSources } from '../actions/action-sources';
import { ProtectedTransactions } from '../organization/write-transaction';
import { rejectStoreAccess } from '../permissions/store-access.service';
import { taskFields } from './transfer-batch';
import { MemberQuery, openStatuses } from './transfer-inputs';

@Injectable()
export class TransferPeople {
  constructor(private readonly transactions: ProtectedTransactions) {}
  members(query: MemberQuery) {
    return this.transactions.readScope('handover.preview', async (tx, plan) => {
      const platform = businessAccess();
      const stores: { id: string; name: string; region?: { path: string } }[] = platform
        ? await platform.db.replicaStores(undefined, plan)
        : await tx.store.findMany({
            where: storeWhere(plan),
            select: { id: true, name: true, region: { select: { path: true } } },
          });
      const visible = new Set(stores.map((s) => s.id));
      if (query.storeId && !visible.has(query.storeId))
        return rejectStoreAccess(tx, [query.storeId]);
      const selected = stores.filter((s) => !query.storeId || s.id === query.storeId);
      const names = new Map(selected.map((s) => [s.id, s.name]));
      const storeId = { in: [...names.keys()] };
      function create(storeId: string, membershipId: string, name: string) {
        return {
          storeId,
          storeName: names.get(storeId)!,
          membershipId,
          name,
          roles: [] as { id: string; name: string }[],
          assigneeCount: 0,
          reviewerCount: 0,
          pendingInspectionCount: 0,
        };
      }
      const rows = new Map<string, ReturnType<typeof create>>();
      const matched = new Set<string>();
      function row(storeId: string, id: string, name: string) {
        const key = storeId + ':' + id;
        const item = rows.get(key) ?? create(storeId, id, name);
        rows.set(key, item);
        if (query.keyword && name.includes(query.keyword)) matched.add(key);
        return item;
      }
      const grants = platform
        ? []
        : await tx.memberGrant.findMany({
            where: {
              status: 'ACTIVE',
              profile: { accessStatus: { not: 'DISABLED' }, removedAt: null },
              role: { status: 'ACTIVE', deletedAt: null },
            },
            select: {
              membershipId: true,
              profile: { select: { nameSnapshot: true } },
              role: { select: { id: true, name: true } },
              grantScopes: {
                where: { purpose: 'USE' },
                select: {
                  kind: true,
                  storeId: true,
                  region: { select: { status: true, path: true } },
                },
              },
            },
            orderBy: { roleId: 'asc' },
          });
      for (const grant of grants)
        for (const store of selected) {
          if (
            grant.grantScopes.some(
              (s) =>
                s.kind === 'TENANT' ||
                s.storeId === store.id ||
                (s.region?.status === 'ACTIVE' &&
                  s.region.path.length > 1 &&
                  store.region &&
                  withinRegion(store.region.path, s.region.path)),
            )
          )
            row(store.id, grant.membershipId, grant.profile.nameSnapshot).roles.push(grant.role);
        }
      const tasks = await tx.actionItem.findMany({
        where: { storeId, status: { in: openStatuses } },
        select: taskFields,
        orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
      });
      const sources = await verifiedSources(tx, tasks);
      // Do not present the accessible subset of a mixed duty as a transferable batch.
      const blocked = new Set<string>();
      for (const t of tasks) {
        if (!sources.get(t.id)?.every((id) => visible.has(id))) {
          blocked.add(t.storeId + ':' + t.assigneeMembershipId + ':a');
          blocked.add(t.storeId + ':' + t.reviewerMembershipId + ':r');
        }
      }
      for (const t of tasks) {
        if (
          !plan.replica ||
          plan.replica.restriction !== 'SELF' ||
          t.assigneeMembershipId === plan.membershipId
        )
          if (!blocked.has(t.storeId + ':' + t.assigneeMembershipId + ':a'))
            row(t.storeId, t.assigneeMembershipId, t.assigneeNameSnapshot).assigneeCount++;
        if (
          !plan.replica ||
          plan.replica.restriction !== 'SELF' ||
          t.reviewerMembershipId === plan.membershipId
        )
          if (!blocked.has(t.storeId + ':' + t.reviewerMembershipId + ':r'))
            row(t.storeId, t.reviewerMembershipId, t.reviewerNameSnapshot).reviewerCount++;
      }
      const inspections = await tx.inspectionSession.findMany({
        where: {
          storeId,
          aiStatus: 'PENDING_CONFIRM',
          ...(plan.replica?.restriction === 'SELF' && {
            supervisorMembershipId: plan.membershipId,
          }),
        },
        select: { storeId: true, supervisorMembershipId: true, supervisorNameSnapshot: true },
        orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
      });
      for (const s of inspections)
        row(s.storeId, s.supervisorMembershipId, s.supervisorNameSnapshot).pendingInspectionCount++;
      const items = [...rows]
        .filter(
          ([key, r]) =>
            (query.pendingOnly !== 'true' ||
              r.assigneeCount + r.reviewerCount + r.pendingInspectionCount > 0) &&
            (!query.keyword || matched.has(key) || r.storeName.includes(query.keyword)),
        )
        .map(([, r]) => r)
        .sort(
          (a, b) =>
            a.storeId.localeCompare(b.storeId) || a.membershipId.localeCompare(b.membershipId),
        );
      if (platform) return { items: items.map(({ roles: _roles, ...item }) => item) };
      return { items };
    });
  }
}

@Controller('work')
@UseGuards(OperationGuard)
export class OpenWorkController {
  constructor(private readonly people: TransferPeople) {}
  @Get('members')
  @RequireOperation('handover.preview')
  members(@Query() query: unknown) {
    const parsed = memberQuery.omit({ pendingOnly: true }).safeParse(query);
    if (!parsed.success) fail('INVALID_REQUEST');
    if (!businessAccess()) fail('ACCESS_DENIED');
    return this.people.members(parsed.data);
  }
}
