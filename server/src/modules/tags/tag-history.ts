import { Biz } from '@prisma/client';
import { PrismaService } from '../../infra/prisma/prisma.service';

export type HistoricalTag = { id: string; name: string };

// Relations created before snapshots were introduced still have a required tag FK.
export function historicalTagName(row: {
  tagNameSnapshot: string | null;
  tagItem: { name: string };
}) {
  return row.tagNameSnapshot ?? row.tagItem.name;
}

// Only read the caller's authorized page. Disabled tags remain part of its history.
export async function readHistoricalTags(db: PrismaService, bizType: Biz, authorizedIds: string[]) {
  const byId = new Map<string, HistoricalTag[]>();
  if (!authorizedIds.length) return byId;
  const rows = await db.bizTagRelation.findMany({
    where: { bizType, bizId: { in: authorizedIds } },
    select: {
      bizId: true,
      tagItemId: true,
      tagNameSnapshot: true,
      tagItem: { select: { name: true } },
    },
    orderBy: { tagItemId: 'asc' },
  });
  for (const row of rows) {
    const tags = byId.get(row.bizId) ?? [];
    tags.push({ id: row.tagItemId, name: historicalTagName(row) });
    byId.set(row.bizId, tags);
  }
  return byId;
}

export function presentTags(tags: HistoricalTag[] = []) {
  return { tag_item_ids: tags.map((tag) => tag.id), tag_items: tags };
}
