-- 仅在初始迁移后执行一次，Prisma 6 无法完整表达这些约束。
BEGIN;
CREATE UNIQUE INDEX one_active_manager ON user_store_roles(tenant_id, store_id)
  WHERE role_code = 'MANAGER' AND status = 'ACTIVE';
-- SOP proposals have an independent promoted_sop_id and are not direct conversions.
CREATE UNIQUE INDEX one_direct_memo_action ON action_items(tenant_id,source_id)
  WHERE source_type = 'MEMO' AND action_type <> 'SOP_SUGGESTION';
ALTER TABLE action_items ADD CONSTRAINT memo_source_required CHECK (
  source_type <> 'MEMO' OR source_id IS NOT NULL
);
ALTER TABLE tag_items ADD CONSTRAINT other_not_loss CHECK (NOT (is_default_other AND counts_as_loss));
CREATE UNIQUE INDEX one_default_other ON tag_items(tenant_id, category_id)
  WHERE is_default_other;
ALTER TABLE tag_items ADD CONSTRAINT valid_other CHECK (
  is_default_other = (name = '其他') AND (NOT is_default_other OR status = 'ENABLED')
);
ALTER TABLE notification_logs ADD CONSTRAINT subscription_whitelist CHECK (
  channel = 'IN_APP' OR scene IN ('FOOD_SAFETY_DISPATCH','VERIFY_PENDING','OVERDUE_ALERT')
);
ALTER TABLE tenant_rules ADD CONSTRAINT positive_thresholds CHECK (
  least(loss_days, loss_count, sop_days, sop_stores, sop_count, tag_limit) > 0 AND tag_limit <= 20
);
ALTER TABLE notification_logs ADD CONSTRAINT handover_memo_only CHECK (
  scene <> 'HANDOVER_ASSIGNED' OR (channel = 'IN_APP' AND biz_type = 'MEMO_CARD')
);
ALTER TABLE action_items ADD CONSTRAINT action_keywords_array CHECK (
  jsonb_typeof(free_keywords) = 'array'
);
ALTER TABLE inspection_sessions ADD CONSTRAINT manual_mode_preserved CHECK (
  submitted_inspect_mode IS NULL OR inspect_mode IS NOT DISTINCT FROM submitted_inspect_mode
);
CREATE FUNCTION preserve_fixed_fields() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'Protected fields in %', TG_TABLE_NAME USING ERRCODE = '23514';
END $$;
CREATE TRIGGER fixed_categories BEFORE UPDATE OR DELETE ON tag_categories
  FOR EACH ROW WHEN (OLD.is_system_fixed) EXECUTE FUNCTION preserve_fixed_fields();
CREATE TRIGGER protect_other BEFORE DELETE ON tag_items
  FOR EACH ROW WHEN (OLD.is_default_other) EXECUTE FUNCTION preserve_fixed_fields();
CREATE TRIGGER stable_tag BEFORE UPDATE ON tag_items FOR EACH ROW
  WHEN (OLD.id <> NEW.id OR OLD.tenant_id <> NEW.tenant_id OR OLD.category_id <> NEW.category_id
    OR OLD.is_default_other <> NEW.is_default_other) EXECUTE FUNCTION preserve_fixed_fields();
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
CREATE TRIGGER original_deadline BEFORE UPDATE ON action_items FOR EACH ROW
  WHEN (NEW.original_deadline_at IS DISTINCT FROM OLD.original_deadline_at)
  EXECUTE FUNCTION preserve_fixed_fields();
-- 历史单、巡查派单、记事转单等未使用独立创建接口的记录保留两个 NULL。
ALTER TABLE action_items ADD CONSTRAINT action_create_receipt CHECK (
  (client_msg_id IS NULL AND create_payload_hash IS NULL) OR
  (client_msg_id IS NOT NULL AND create_payload_hash IS NOT NULL
    AND create_payload_hash ~ '^[0-9a-f]{64}$'
    AND action_type = 'ACTION_PLAN' AND source_type = 'MANUAL' AND source_id IS NULL)
);
CREATE TRIGGER stable_action_create_receipt BEFORE UPDATE ON action_items FOR EACH ROW
  WHEN (OLD.client_msg_id IS DISTINCT FROM NEW.client_msg_id
    OR OLD.create_payload_hash IS DISTINCT FROM NEW.create_payload_hash
    OR (OLD.client_msg_id IS NOT NULL AND
      (OLD.tenant_id <> NEW.tenant_id OR OLD.creator_user_id <> NEW.creator_user_id)))
  EXECUTE FUNCTION preserve_fixed_fields();
CREATE TRIGGER stable_inspection_input BEFORE UPDATE ON inspection_sessions FOR EACH ROW
  WHEN (OLD.submitted_inspect_mode IS DISTINCT FROM NEW.submitted_inspect_mode
    OR OLD.submitted_by_user_id <> NEW.submitted_by_user_id
    OR OLD.client_msg_id <> NEW.client_msg_id OR OLD.tenant_id <> NEW.tenant_id
    OR OLD.store_id <> NEW.store_id OR OLD.raw_text <> NEW.raw_text
    OR OLD.image_urls <> NEW.image_urls)
  EXECUTE FUNCTION preserve_fixed_fields();
-- 即使同一毫秒内转出再转回，旧预览也必须失效。
CREATE FUNCTION advance_revision() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.revision := OLD.revision + 1;
  RETURN NEW;
END $$;
CREATE TRIGGER inspection_revision BEFORE UPDATE ON inspection_sessions
  FOR EACH ROW EXECUTE FUNCTION advance_revision();
CREATE TRIGGER action_revision BEFORE UPDATE ON action_items
  FOR EACH ROW EXECUTE FUNCTION advance_revision();
ALTER TABLE voice_memos ADD CONSTRAINT valid_ai_attempt CHECK (
  ai_retry_count >= 0 AND ai_attempt_count BETWEEN 0 AND 2
  AND (ai_execution_started_at IS NULL) = (ai_attempt_count = 0)
  AND ai_execution_started_at >= ai_batch_started_at
);
ALTER TABLE inspection_sessions ADD CONSTRAINT valid_ai_attempt CHECK (
  ai_retry_count >= 0 AND ai_attempt_count BETWEEN 0 AND 2
  AND (ai_execution_started_at IS NULL) = (ai_attempt_count = 0)
  AND ai_execution_started_at >= ai_batch_started_at
);

CREATE FUNCTION guard_ai_batch() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.ai_retry_count <> OLD.ai_retry_count THEN
    IF OLD.ai_status::text <> 'FAILED' OR NEW.ai_status::text NOT IN ('PENDING','PROCESSING')
       OR NEW.ai_retry_count <> OLD.ai_retry_count + 1 THEN
      RAISE EXCEPTION 'Invalid AI retry' USING ERRCODE = '23514';
    END IF;
    NEW.ai_batch_started_at := clock_timestamp();
    NEW.updated_at := NEW.ai_batch_started_at;
    NEW.ai_execution_started_at := NULL;
    NEW.ai_attempt_count := 0;
    NEW.ai_error_msg := NULL;
  ELSIF OLD.ai_status::text = 'FAILED' AND NEW.ai_status::text IN ('PENDING','PROCESSING') THEN
    RAISE EXCEPTION 'Missing AI retry increment' USING ERRCODE = '23514';
  ELSIF NEW.ai_batch_started_at <> OLD.ai_batch_started_at
      OR (OLD.ai_execution_started_at IS NOT NULL AND
          NEW.ai_execution_started_at IS DISTINCT FROM OLD.ai_execution_started_at)
      OR NEW.ai_attempt_count NOT BETWEEN OLD.ai_attempt_count AND OLD.ai_attempt_count + 1 THEN
    RAISE EXCEPTION 'Invalid AI budget change' USING ERRCODE = '23514';
  END IF;
  IF OLD.ai_status::text IN ('PENDING','PROCESSING')
     AND (NEW.ai_attempt_count > OLD.ai_attempt_count OR NEW.ai_status::text IN ('SUCCESS','PENDING_CONFIRM'))
     AND (clock_timestamp() >= NEW.ai_batch_started_at + interval '180 seconds'
          OR clock_timestamp() >= NEW.ai_execution_started_at + interval '120 seconds') THEN
    RAISE EXCEPTION 'Expired AI batch' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER memo_ai_batch BEFORE UPDATE ON voice_memos
  FOR EACH ROW EXECUTE FUNCTION guard_ai_batch();
CREATE TRIGGER inspection_ai_batch BEFORE UPDATE ON inspection_sessions
  FOR EACH ROW EXECUTE FUNCTION guard_ai_batch();

-- Preserve the source snapshot when copying a card to an action. Existing
-- rows without a snapshot continue to resolve through their tenant/tag FK.
CREATE FUNCTION capture_tag_name() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF NEW.tag_name_snapshot IS DISTINCT FROM OLD.tag_name_snapshot OR
       (NEW.tenant_id, NEW.biz_type, NEW.biz_id, NEW.tag_item_id) IS DISTINCT FROM
       (OLD.tenant_id, OLD.biz_type, OLD.biz_id, OLD.tag_item_id) THEN
      RAISE EXCEPTION 'Replace the tag association instead of rewriting history'
        USING ERRCODE = '23514';
    END IF;
  ELSIF NEW.tag_name_snapshot IS NULL THEN
    SELECT name INTO NEW.tag_name_snapshot FROM tag_items
      WHERE tenant_id = NEW.tenant_id AND id = NEW.tag_item_id;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER capture_tag_name_at_link BEFORE INSERT OR UPDATE ON biz_tag_relations
  FOR EACH ROW EXECUTE FUNCTION capture_tag_name();
COMMIT;
