import type { Prisma } from '@prisma/client';
import { z } from 'zod';
import { Models } from '../../infra/prisma/prisma.service';
import { memberQuery, pagination } from '../organization/inputs';

// This is local employment history, not a directory of eligible recipients.
// Scope the search to the tenant before paginating. A match through a duty
// snapshot never turns into a lookup by account or a join to a new employment.
function byName(keyword: string): Prisma.BusinessProfileWhereInput {
  const name = { contains: keyword.replace(/[\\%_]/g, '\\$&'), mode: 'insensitive' as const };
  return {
    OR: [
      { nameSnapshot: name },
      { assigneeActionItems: { some: { assigneeNameSnapshot: name } } },
      { reviewerActionItems: { some: { reviewerNameSnapshot: name } } },
      { supervisorInspectionSessions: { some: { supervisorNameSnapshot: name } } },
      { assigneeDefaults: { some: { assigneeNameSnapshot: name } } },
      { reviewerDefaults: { some: { reviewerNameSnapshot: name } } },
    ],
  };
}
export async function history(tx: Models, input: z.output<typeof memberQuery>) {
  const { keyword, limit, cursor } = input;
  const { args, page } = pagination('departures:' + JSON.stringify(keyword ?? ''), {
    limit: String(limit),
    cursor,
  });
  const rows = await tx.businessProfile.findMany({
    where: { membershipId: args.where.id, ...(keyword && byName(keyword)) },
    orderBy: { membershipId: 'asc' },
    take: args.take,
    select: { membershipId: true, nameSnapshot: true, accessStatus: true, removedAt: true },
  });
  return page(
    rows.map((row) => ({ ...row, id: row.membershipId })),
    (r) => ({
      membership_id: r.membershipId,
      name: r.nameSnapshot,
      access_status: r.accessStatus,
      removed_at: r.removedAt,
    }),
  );
}
