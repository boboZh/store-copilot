import { ConflictException, ForbiddenException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { z } from 'zod';
import { requestContext } from '../../common/context/request-context';
import { PrismaService } from '../../infra/prisma/prisma.service';
import { decodeCursor, encodeCursor, parse, query, uuid } from '../organization/inputs';
import { write } from '../organization/write-transaction';
import { StoreAccessService } from '../permissions/store-access.service';
import { readHistoricalTags } from '../tags/tag-history';
import { openStatuses } from '../transfers/transfer-inputs';
import { lockWorkStore } from '../transfers/work-store-lock';
import { covered, sourceStores, supervisor } from './scope';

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
  title: true,
  description: true,
  status: true,
  creatorNameSnapshot: true,
  reviewerUserId: true,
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

export async function presentSuggestions(db: PrismaService, rows: Row[]) {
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
      can_review: pending && row.reviewerUserId === requestContext.requireUser(),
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
  access: StoreAccessService,
  input: z.output<typeof poolQuery>,
) {
  const { supervised } = await supervisor(access);
  const resource = 'sop-pool:' + (input.status ?? 'ALL');
  let after = input.cursor ? parse(position, decodeCursor(resource, input.cursor)) : undefined;
  const rows: Row[] = [];
  // Filter before counting the page or encoding a cursor. Never serialize source data.
  while (rows.length <= input.limit) {
    const batch: Row[] = await db.actionItem.findMany({
      where: {
        actionType: 'SOP_SUGGESTION',
        storeId: { in: [...supervised] },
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
    for (const row of batch) if (covered(row, supervised)) rows.push(row);
    if (batch.length <= input.limit) break;
    after = batch[batch.length - 1];
  }
  const last = rows[input.limit - 1];
  return {
    items: await presentSuggestions(db, rows.slice(0, input.limit)),
    next_cursor:
      rows.length > input.limit
        ? encodeCursor(resource, { id: last.id, createdAt: last.createdAt })
        : null,
  };
}

export async function authorizedRows(db: PrismaService, supervised: Set<string>, ids: string[]) {
  const rows = await db.actionItem.findMany({
    where: { id: { in: ids }, actionType: 'SOP_SUGGESTION', storeId: { in: [...supervised] } },
    select: selection,
  });
  if (rows.length !== ids.length || rows.some((r) => !covered(r, supervised)))
    throw new ForbiddenException('建议不可用或管辖范围已变化');
  const byId = new Map(rows.map((r) => [r.id, r]));
  return ids.map((id) => byId.get(id)!);
}

export function reviewSuggestion(
  db: PrismaService,
  access: StoreAccessService,
  id: string,
  input: z.output<typeof reviewInput>,
) {
  return write(db, async () => {
    const scope = await supervisor(access);
    const [initial] = await authorizedRows(db, scope.supervised, [id]);
    if (initial.reviewerUserId !== scope.operator.userId)
      throw new ForbiddenException('仅当前复核人可回填');
    for (const store of [...sourceStores(initial)].sort()) await lockWorkStore(db, store);
    const { supervised, operator } = await supervisor(access);
    const [row] = await authorizedRows(db, supervised, [id]);
    if (row.reviewerUserId !== operator.userId) throw new ForbiddenException('仅当前复核人可回填');
    const accepted = input.status === 'DONE';
    const now = new Date();
    const changed = await db.actionItem.updateMany({
      where: {
        id,
        revision: row.revision,
        actionType: 'SOP_SUGGESTION',
        reviewerUserId: operator.userId,
        status: { in: openStatuses },
      },
      data: {
        status: input.status,
        completedAt: accepted ? now : null,
        closeReason: accepted ? null : input.content_text,
      },
    });
    if (changed.count !== 1) throw new ConflictException('建议已评审或已变更，请刷新');
    await db.actionItemLog.create({
      data: {
        tenantId: requestContext.requireTenant(),
        actionItemId: id,
        operatorUserId: operator.userId,
        operatorNameSnapshot: operator.userNameSnapshot,
        logType: accepted ? 'APPROVE' : 'CLOSE',
        contentText: input.content_text,
        createdAt: now,
      },
    });
    return (await presentSuggestions(db, await authorizedRows(db, supervised, [id])))[0];
  });
}
