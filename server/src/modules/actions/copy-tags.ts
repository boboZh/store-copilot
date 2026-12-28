import type { BizTagRelation } from '@prisma/client';
import { PrismaService } from '../../infra/prisma/prisma.service';
import { requestContext } from '../../common/context/request-context';

// Copy the source snapshot even after a rename. For legacy nulls the insert trigger
// captures the current name. Neither path creates new keyword hits.
export async function copyTags(
  db: PrismaService,
  type: 'MEMO_CARD' | 'INSPECTION_CARD',
  sourceId: string,
  actionId: string,
) {
  if (!db.inTransaction) throw new Error('复制标签需要待办事务');
  const rows = await db.bizTagRelation.findMany({
    where: { bizType: type, bizId: sourceId },
    select: { tagItemId: true, tagNameSnapshot: true },
  });
  await insertActionTags(
    db,
    rows.map((tag) => ({ ...tag, actionId })),
  );
}

type ActionTag = Pick<BizTagRelation, 'tagItemId' | 'tagNameSnapshot'> & { actionId: string };

export async function insertActionTags(db: PrismaService, rows: readonly ActionTag[]) {
  if (!db.inTransaction) throw new Error('复制标签需要待办事务');
  if (rows.length)
    await db.bizTagRelation.createMany({
      data: rows.map(({ actionId, tagItemId, tagNameSnapshot }) => ({
        tenantId: requestContext.requireTenant(),
        bizType: 'ACTION_ITEM' as const,
        bizId: actionId,
        tagItemId,
        tagNameSnapshot,
      })),
    });
}
