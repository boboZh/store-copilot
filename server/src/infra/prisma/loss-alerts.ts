import { Prisma } from '@prisma/client';

// 在分组前限制可读来源，同一张卡的多个报损标签只计一次。
export function lossAlertsSql(
  tenant: string,
  storeIds: string[],
  now: Date,
  triggerId?: string,
  visibility: Prisma.Sql = Prisma.empty,
) {
  const trigger = triggerId ? Prisma.sql`AND bool_or(c.id = ${triggerId}::uuid)` : Prisma.empty;
  return Prisma.sql`
      WITH clock AS (SELECT (${now}::timestamptz AT TIME ZONE 'Asia/Shanghai')::date AS today)
      SELECT m.store_id
      FROM voice_memos m CROSS JOIN clock
      JOIN tenant_rules r ON r.tenant_id = m.tenant_id
      JOIN memo_cards c ON c.tenant_id = m.tenant_id AND c.memo_id = m.id
      JOIN biz_tag_relations b ON b.tenant_id = c.tenant_id AND b.biz_type = 'MEMO_CARD' AND b.biz_id = c.id
      JOIN tag_items t ON t.tenant_id = c.tenant_id AND t.id = b.tag_item_id AND t.category_id = c.category_id
      JOIN tag_categories k ON k.tenant_id = c.tenant_id AND k.id = c.category_id
      WHERE m.tenant_id = ${tenant} AND m.store_id = ANY(${storeIds}::uuid[])
        ${visibility}
        AND k.workstream = 'A' AND k.code = 'LOSS' AND t.counts_as_loss
        AND today - (m.created_at AT TIME ZONE 'Asia/Shanghai')::date < r.loss_days
        AND m.created_at < ((today + 1)::timestamp AT TIME ZONE 'Asia/Shanghai')
      GROUP BY m.store_id, r.loss_count
      HAVING count(DISTINCT c.id) >= r.loss_count ${trigger}
  `;
}
