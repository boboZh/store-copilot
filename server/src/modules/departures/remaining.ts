import { businessAccess } from '../permissions/business-v2';
import { Models } from '../../infra/prisma/prisma.service';
import { verifiedSources } from '../actions/action-sources';
import { grantView, withGrant } from '../permissions/grant-boundary';
import { taskFields } from '../transfers/transfer-batch';
import { openStatuses } from '../transfers/transfer-inputs';

function storeRow(store_id: string) {
  return {
    store_id,
    assignee_count: 0,
    reviewer_count: 0,
    pending_inspection_count: 0,
    default_assignee: false,
    default_reviewer: false,
    blockers: [] as string[],
  };
}

// Tenant-wide check. Never filter by active grants, store status or a handover page.
// A multi-source task stays one responsibility, at its primary store.
export async function remaining(tx: Models, membershipId: string) {
  const stores = new Map<string, ReturnType<typeof storeRow>>();
  function row(id: string) {
    const item = stores.get(id) ?? storeRow(id);
    stores.set(id, item);
    return item;
  }
  const assignee = { assigneeMembershipId: membershipId };
  const reviewer = { reviewerMembershipId: membershipId };
  const tasks = await tx.actionItem.findMany({
    where: { status: { in: openStatuses }, OR: [assignee, reviewer] },
    select: taskFields,
  });
  const sources = await verifiedSources(tx, tasks);
  const primariesBySource = new Map<string, Set<ReturnType<typeof storeRow>>>();
  for (const task of tasks) {
    const item = row(task.storeId);
    if (task.assigneeMembershipId === membershipId) item.assignee_count++;
    if (task.reviewerMembershipId === membershipId) item.reviewer_count++;
    for (const id of sources.get(task.id) ?? []) {
      if (id === task.storeId) continue;
      const primaries = primariesBySource.get(id) ?? new Set<typeof item>();
      primaries.add(item);
      primariesBySource.set(id, primaries);
    }
  }
  for (const duty of await tx.storeDefault.findMany({ where: { OR: [assignee, reviewer] } })) {
    const item = row(duty.storeId);
    item.default_assignee = duty.assigneeMembershipId === membershipId;
    item.default_reviewer = duty.reviewerMembershipId === membershipId;
  }
  const inspections = await tx.inspectionSession.groupBy({
    by: ['storeId', 'aiStatus'],
    where: {
      supervisorMembershipId: membershipId,
      aiStatus: { in: ['PROCESSING', 'PENDING_CONFIRM'] },
    },
    _count: true,
  });
  for (const inspection of inspections) {
    const item = row(inspection.storeId);
    if (inspection.aiStatus === 'PROCESSING')
      item.blockers.push('还有 ' + inspection._count + ' 次巡查正在处理，请等待处理结束');
    else item.pending_inspection_count = inspection._count;
  }
  const affectedIds = new Set([...stores.keys(), ...primariesBySource.keys()]);
  const platform = businessAccess();
  const affected = platform
    ? await platform.db.replicaStores([...affectedIds])
    : await tx.store.findMany({
        where: { id: { in: [...affectedIds] } },
        select: { id: true, status: true, region: { select: { status: true } } },
        orderBy: { id: 'asc' },
      });
  for (const store of affected) {
    for (const primary of primariesBySource.get(store.id) ?? []) {
      if ('region' in store && store.region.status !== 'ACTIVE')
        primary.blockers.push(`SOP 来源门店 ${store.id} 所属区域已停用，请恢复后处理`);
      if (store.status === 'ARCHIVED') primary.blockers.push(`SOP 来源门店 ${store.id} 已归档`);
      else if (!platform && store.status !== 'ACTIVE')
        primary.blockers.push(`SOP 来源门店 ${store.id} 已停用，请恢复后处理`);
    }
    const item = stores.get(store.id);
    if (!item) continue;
    if ('region' in store && store.region.status !== 'ACTIVE')
      item.blockers.push('区域已停用，请恢复后处理');
    if (store.status === 'ARCHIVED') item.blockers.push('门店已归档');
    else if (!platform && store.status !== 'ACTIVE') item.blockers.push('门店已停用，请恢复后处理');
    if (item.assignee_count) item.blockers.push('执行任务尚未交接');
    if (item.reviewer_count) item.blockers.push('复核任务尚未交接');
    if (item.pending_inspection_count) item.blockers.push('待确认巡查尚未交接');
    if (item.default_assignee) item.blockers.push('请更换或清空默认执行人');
    if (item.default_reviewer) item.blockers.push('请更换或清空默认复核人');
  }
  const grants = platform
    ? []
    : await tx.memberGrant.findMany({
        where: { membershipId, status: 'ACTIVE' },
        include: withGrant,
        orderBy: { id: 'asc' },
      });
  return {
    stores: [...stores.values()].sort((a, b) => a.store_id.localeCompare(b.store_id)),
    grants: grants.map(grantView),
  };
}
