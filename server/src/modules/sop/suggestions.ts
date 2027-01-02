import { ownTask } from './scope';
import { NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { z } from 'zod';
import { requestContext } from '../../common/context/request-context';
import { PrismaService } from '../../infra/prisma/prisma.service';
import { decodeCursor, encodeCursor, parse, query, uuid } from '../organization/inputs';
import { ReportWork, project, revisionConflict } from '../memos/report-work';
import { AuthorizationService } from '../permissions/store-access.service';
import { readHistoricalTags } from '../tags/tag-history';
import { openStatuses } from '../transfers/transfer-inputs';
import { denied, outsideScope } from '../permissions/authorization-errors';
import { TaskScope } from '../actions/action-access';
import { sourceStores, verifiedSources } from '../actions/action-sources';
import { sopScope } from './scope';

export const poolQuery = query.extend({ status: z.enum(['PENDING', 'DONE', 'CLOSED']).optional() });
export const reviewInput = z
  .object({
    status: z.enum(['DONE', 'CLOSED']),
    content_text: z
      .string()
      .trim()
      .min(1)
      .refine((s) => !/[\0\p{Surrogate}]/u.test(s)),
  })
  .strict();
const position = z.object({ id: uuid, createdAt: z.string().datetime().pipe(z.coerce.date()) });
const selection = {
  id: true,
  storeId: true,
  sopSnapshot: true,
  actionType: true,
  sourceType: true,
  sourceId: true,
  title: true,
  description: true,
  status: true,
  creatorNameSnapshot: true,
  reviewerMembershipId: true,
  createdAt: true,
  revision: true,
  logs: {
    where: { logType: { in: ['APPROVE', 'CLOSE'] } },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    take: 1,
    select: { contentText: true, operatorNameSnapshot: true, createdAt: true },
  },
} satisfies Prisma.ActionItemSelect;
type Row = Prisma.ActionItemGetPayload<{ select: typeof selection }>;
const counts = z.object({
  store_count: z.number().int().positive(),
  hit_count: z.number().int().positive(),
});

export async function presentSuggestions(db: PrismaService, rows: Row[], scope: TaskScope) {
  const tags = await readHistoricalTags(
    db,
    'ACTION_ITEM',
    rows.map((r) => r.id),
  );
  return rows.map((row) => {
    const snapshot = row.sopSnapshot === null ? null : counts.parse(row.sopSnapshot);
    const pending = openStatuses.includes(row.status);
    const log = pending ? undefined : row.logs[0];
    return {
      id: row.id,
      title: row.title,
      description: row.description,
      status: row.status,
      creator_name_snapshot: row.creatorNameSnapshot,
      created_at: row.createdAt,
      can_review:
        pending &&
        scope.has('sop.review') &&
        row.reviewerMembershipId === requestContext.requireSubject().membershipId,
      tags: (tags.get(row.id) ?? []).map((t) => t.name),
      store_count: snapshot?.store_count ?? null,
      hit_count: snapshot?.hit_count ?? null,
      review_text: log?.contentText ?? null,
      reviewed_by: log?.operatorNameSnapshot ?? null,
      reviewed_at: log?.createdAt ?? null,
    };
  });
}

export async function pool(
  db: PrismaService,
  access: AuthorizationService,
  input: z.output<typeof poolQuery>,
) {
  const scope = await sopScope(db, access, 'sop.read');
  const resource = 'sop-pool:' + (input.status ?? 'ALL');
  let after = input.cursor ? parse(position, decodeCursor(resource, input.cursor)) : undefined;
  const rows: Row[] = [];
  // Filter before counting the page or encoding a cursor. Never serialize source data.
  while (rows.length <= input.limit) {
    const batch: Row[] = await db.actionItem.findMany({
      where: {
        ...ownTask(),
        actionType: 'SOP_SUGGESTION',
        storeId: { in: [...scope.stores] },
        status: input.status === 'PENDING' ? { in: openStatuses } : input.status,
        OR: after
          ? [
              { createdAt: { lt: after.createdAt } },
              { createdAt: after.createdAt, id: { lt: after.id } },
            ]
          : undefined,
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: input.limit + 1,
      select: selection,
    });
    const verified = await verifiedSources(db, batch, scope);
    for (const row of batch) if (verified.has(row.id)) rows.push(row);
    if (batch.length <= input.limit) break;
    after = batch[batch.length - 1];
  }
  const last = rows[input.limit - 1];
  return {
    items: await presentSuggestions(db, rows.slice(0, input.limit), scope),
    next_cursor:
      rows.length > input.limit
        ? encodeCursor(resource, { id: last.id, createdAt: last.createdAt })
        : null,
  };
}

export async function authorizedRows(db: PrismaService, scope: TaskScope, ids: string[]) {
  const rows = await db.actionItem.findMany({
    where: { ...ownTask(), id: { in: ids }, actionType: 'SOP_SUGGESTION' },
    select: selection,
  });

  if (rows.length !== ids.length) throw new NotFoundException();
  if (rows.some((row) => sourceStores(row).some((id) => !scope.stores.has(id)))) outsideScope();
  if ((await verifiedSources(db, rows, scope)).size !== ids.length)
    denied('BUSINESS_CONDITION_DENIED');
  const byId = new Map(rows.map((row) => [row.id, row]));
  return ids.map((id) => byId.get(id)!);
}

export async function reviewSuggestion(
  db: PrismaService,
  access: AuthorizationService,
  work: ReportWork,
  id: string,
  input: z.output<typeof reviewInput>,
) {
  const actor = requestContext.requireSubject();
  async function current() {
    const scope = await sopScope(db, access, 'sop.review');
    const [row] = await authorizedRows(db, scope, [id]);
    if (row.reviewerMembershipId !== actor.membershipId) denied('BUSINESS_CONDITION_DENIED');
    return row;
  }
  const initial = await db.$transaction(current, { isolationLevel: 'RepeatableRead' });
  await work.write(
    'sop.review',
    initial.storeId,
    [],
    async (_, __, name) => {
      const row = await current();
      if (row.revision !== initial.revision) revisionConflict('建议已变更，请刷新');
      const accepted = input.status === 'DONE';
      const now = new Date();
      const changed = await db.actionItem.updateMany({
        where: {
          id,
          revision: row.revision,
          actionType: 'SOP_SUGGESTION',
          reviewerMembershipId: actor.membershipId,
          status: { in: openStatuses },
        },
        data: {
          status: input.status,
          completedAt: accepted ? now : null,
          closeReason: accepted ? null : input.content_text,
        },
      });
      if (changed.count !== 1) revisionConflict('建议已评审或已变更，请刷新');
      await db.actionItemLog.create({
        data: {
          tenantId: requestContext.requireTenant(),
          actionItemId: id,
          operatorMembershipId: actor.membershipId,
          operatorNameSnapshot: name,
          operatorAccountId: actor.accountId,
          logType: accepted ? 'APPROVE' : 'CLOSE',
          contentText: input.content_text,
          createdAt: now,
        },
      });
    },
    sourceStores(initial),
  );
  return project([id], () =>
    db.$transaction(
      async () => {
        const scope = await sopScope(db, access, 'sop.read');
        return (await presentSuggestions(db, await authorizedRows(db, scope, [id]), scope))[0];
      },
      { isolationLevel: 'RepeatableRead' },
    ),
  );
}
