BEGIN;
LOCK TABLE action_items, memo_cards IN SHARE ROW EXCLUSIVE MODE;
DO $$
BEGIN
  IF EXISTS (SELECT FROM action_items WHERE source_type = 'MEMO' AND source_id IS NULL)
    OR EXISTS (
      SELECT tenant_id, source_id FROM action_items
      WHERE source_type = 'MEMO' AND action_type <> 'SOP_SUGGESTION'
      GROUP BY tenant_id, source_id HAVING count(*) > 1
    ) OR EXISTS (
      SELECT FROM action_items a LEFT JOIN memo_cards c
        ON c.tenant_id = a.tenant_id AND c.id = a.source_id
      LEFT JOIN voice_memos m ON m.tenant_id = c.tenant_id AND m.id = c.memo_id
      WHERE a.source_type = 'MEMO' AND a.action_type <> 'SOP_SUGGESTION'
        AND (c.action_item_id IS DISTINCT FROM a.id OR m.store_id IS DISTINCT FROM a.store_id)
    ) OR EXISTS (
      SELECT FROM memo_cards c LEFT JOIN action_items a
        ON a.tenant_id = c.tenant_id AND a.id = c.action_item_id
      WHERE c.action_item_id IS NOT NULL AND
        (a.source_type IS DISTINCT FROM 'MEMO' OR a.action_type = 'SOP_SUGGESTION'
          OR a.source_id IS DISTINCT FROM c.id)
    ) THEN
    RAISE EXCEPTION 'Review missing, duplicate or inconsistent MEMO action links before migration';
  END IF;
END $$;
ALTER TABLE tag_items ADD COLUMN counts_as_loss boolean NOT NULL DEFAULT false;
-- SOP proposals have an independent promoted_sop_id and are not direct conversions.
CREATE UNIQUE INDEX one_direct_memo_action ON action_items(tenant_id,source_id)
  WHERE source_type = 'MEMO' AND action_type <> 'SOP_SUGGESTION';
ALTER TABLE action_items ADD CONSTRAINT memo_source_required CHECK (
  source_type <> 'MEMO' OR source_id IS NOT NULL
);
ALTER TABLE tag_items ADD CONSTRAINT other_not_loss CHECK (NOT (is_default_other AND counts_as_loss));
COMMIT;
