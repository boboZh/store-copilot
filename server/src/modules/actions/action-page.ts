import { ForbiddenException } from '@nestjs/common';
import { rejectStoreAccess } from '../permissions/store-access.service';
import { ActionItem, Prisma } from '@prisma/client';
import { requestContext } from '../../common/context/request-context';
import { PrismaService } from '../../infra/prisma/prisma.service';
import { decodeCursor, encodeCursor, parse } from '../organization/inputs';
import { TagRelationsService } from '../tags/tag-relations.service';
import { actionPosition, ActionQuery } from './inputs';

import { TaskScope as Scope, latestDecisions } from './action-access';
import { verifiedSources } from './action-sources';
import { digest } from './confirmations';
type Where = Prisma.ActionItemWhereInput;
const red: Where = { riskLevel: 'FOOD_SAFETY_REDLINE' };
// An older rejection alone is insufficient. Verify the last decision before counting a row.
const candidate: Where = {
  actionType: 'COMPLIANCE_FIX',
  status: 'TODO',
  logs: { some: { logType: 'REJECT' } },
};
const buckets = [
  { filter: { AND: [red, candidate] }, rejected: true },
  { filter: red, rejected: false },
  { filter: { AND: [{ NOT: red }, candidate] }, rejected: true },
  { filter: { NOT: red }, rejected: false },
];

function scopeFilter(q: ActionQuery, scope: Scope, now: Date): Where {
  const user = requestContext.requireSubject().membershipId;
  const mine = q.view === 'MINE';
  const allowed = scope.stores;
  if (!allowed.size) throw new ForbiddenException('无该门店待办访问权限');
  if (q.action_type === 'SOP_SUGGESTION' && !scope.has('sop.read'))
    throw new ForbiddenException('缺少建议池读权');
  const filters: Where[] = [
    {
      storeId: q.store_id ?? { in: [...allowed] },
      status: { in: ['TODO', 'IN_PROGRESS_OR_VERIFY'] },
    },
    { OR: [{ assigneeMembershipId: user }, { reviewerMembershipId: user }] },
    {
      categoryId: q.category_id,
      actionType: q.action_type,
      status: q.status,
      createdAt: { gte: q.from, lte: q.to },
    },
  ];
  // An inspection may assign a legacy SOP task to an ordinary employee.
  // Promoted suggestions still require all source stores before pagination below.
  if (!mine) {
    const nextDay = new Date(now.getTime() + 86400000 + 28800000).toISOString().slice(0, 10);
    const tomorrow = new Date(nextDay + 'T00:00:00+08:00');
    const attention: Where = {
      OR: [
        {
          actionType: { in: ['COMPLIANCE_FIX', 'NEW_STORE_PREP'] },
          status: 'IN_PROGRESS_OR_VERIFY',
          reviewerMembershipId: user,
        },
        { deadlineAt: { lt: tomorrow } },
      ],
    };
    filters.push({ actionType: { not: 'SOP_SUGGESTION' } });
    filters.push(
      q.view === 'ATTENTION'
        ? attention
        : { status: 'TODO', OR: [{ deadlineAt: null }, { deadlineAt: { gte: tomorrow } }] },
    );
  }
  return { AND: filters };
}

function after(row: Pick<ActionItem, 'deadlineAt' | 'id'>): Where {
  const { deadlineAt, id } = row;
  const tie = { deadlineAt, id: { gt: id } };
  return deadlineAt ? { OR: [tie, { deadlineAt: { gt: deadlineAt } }, { deadlineAt: null }] } : tie;
}

// Deadline ascending already puts overdue rows first inside each priority.
// Read bounded slices before hydrating tags and images, even with sparse tag matches.
export async function actionPage(
  db: PrismaService,
  tags: TagRelationsService,
  scope: Scope,
  q: ActionQuery,
  now: Date,
) {
  if (q.store_id && !scope.stores.has(q.store_id)) return rejectStoreAccess(db, [q.store_id]);
  const where = scopeFilter(q, scope, now);
  const resource = 'actions:' + digest({ ...q, cursor: undefined });
  const cursor = q.cursor ? parse(actionPosition, decodeCursor(resource, q.cursor)) : undefined;
  const page: { id: string; deadlineAt: Date | null; bucket: number }[] = [];
  for (
    let bucket = cursor?.bucket ?? 0;
    bucket < buckets.length && page.length <= q.limit;
    bucket++
  ) {
    let seek = cursor?.bucket === bucket ? after(cursor) : {};
    while (page.length <= q.limit) {
      const take = q.tag_item_id ? 200 : q.limit + 1;
      const batch = await db.actionItem.findMany({
        where: { AND: [where, buckets[bucket].filter, seek] },
        orderBy: [{ deadlineAt: { sort: 'asc', nulls: 'last' } }, { id: 'asc' }],
        select: {
          id: true,
          deadlineAt: true,
          storeId: true,
          sopSnapshot: true,
          actionType: true,
          sourceType: true,
          sourceId: true,
          status: true,
        },
        take,
      });
      if (!batch.length) break;
      const verified = await verifiedSources(db, batch, scope);
      const visible = batch.filter((row) => verified.has(row.id));
      const decisions = await latestDecisions(
        db,
        visible.map((row) => row.id),
      );
      const matches = q.tag_item_id
        ? new Set(
            await tags.filter(
              'ACTION_ITEM',
              q.tag_item_id,
              visible.map((row) => row.id),
            ),
          )
        : null;
      for (const row of visible) {
        if (
          (row.actionType === 'COMPLIANCE_FIX' &&
            row.status === 'TODO' &&
            decisions.get(row.id) === 'REJECT') !== buckets[bucket].rejected
        )
          continue;

        if (!matches || matches.has(row.id))
          page.push({ id: row.id, deadlineAt: row.deadlineAt, bucket });
        if (page.length > q.limit) break;
      }
      if (batch.length < take) break;
      seek = after(batch[batch.length - 1]);
    }
  }
  const ids = page.slice(0, q.limit).map((row) => row.id);
  const rows = ids.length ? await db.actionItem.findMany({ where: { id: { in: ids } } }) : [];
  const byId = new Map(rows.map((row) => [row.id, row]));
  return {
    rows: ids.map((id) => byId.get(id)!),
    next_cursor: page.length > q.limit ? encodeCursor(resource, page[q.limit - 1]) : null,
  };
}
