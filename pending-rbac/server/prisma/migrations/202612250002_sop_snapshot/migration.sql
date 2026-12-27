BEGIN;
ALTER TABLE action_items ADD COLUMN sop_snapshot JSONB;
CREATE INDEX memo_cards_tenant_id_promoted_sop_id_idx ON memo_cards(tenant_id, promoted_sop_id);
CREATE INDEX action_items_tenant_id_promoted_sop_id_idx ON action_items(tenant_id, promoted_sop_id);

ALTER TABLE action_items ADD CONSTRAINT valid_sop_snapshot CHECK (
  sop_snapshot IS NULL OR (
    action_type = 'SOP_SUGGESTION' AND jsonb_typeof(sop_snapshot) = 'object'
    AND sop_snapshot ?& ARRAY['sources','from','to','store_count','hit_count','tags']
    AND jsonb_typeof(sop_snapshot->'sources') = 'array'
    AND jsonb_typeof(sop_snapshot->'tags') = 'array'
    AND jsonb_typeof(sop_snapshot->'from') = 'string'
    AND jsonb_typeof(sop_snapshot->'to') = 'string'
    AND jsonb_typeof(sop_snapshot->'store_count') = 'number'
    AND (sop_snapshot->>'store_count') ~ '^[1-9][0-9]*$'
    AND (sop_snapshot->>'store_count')::numeric <= jsonb_array_length(sop_snapshot->'sources')
    AND jsonb_array_length(sop_snapshot->'sources') > 0
    AND sop_snapshot->'hit_count' = to_jsonb(jsonb_array_length(sop_snapshot->'sources'))
  )
);
CREATE TRIGGER stable_sop_snapshot BEFORE UPDATE ON action_items FOR EACH ROW
  WHEN (NEW.sop_snapshot IS DISTINCT FROM OLD.sop_snapshot)
  EXECUTE FUNCTION preserve_fixed_fields();
-- 客诉已提报后才转成整改，沿用同一建议。普通转单仍为 NULL。
CREATE FUNCTION inherit_complaint_sop() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.action_type = 'COMPLIANCE_FIX' AND NEW.source_type = 'MEMO' THEN
    SELECT c.promoted_sop_id INTO NEW.promoted_sop_id
      FROM memo_cards c JOIN tag_categories t ON t.tenant_id = c.tenant_id AND t.id = c.category_id
      WHERE c.tenant_id = NEW.tenant_id AND c.id = NEW.source_id
        AND t.workstream = 'A' AND t.code = 'COMPLAINT';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER inherit_sop BEFORE INSERT ON action_items
  FOR EACH ROW EXECUTE FUNCTION inherit_complaint_sop();
COMMIT;
