-- PostgreSQL 16 supplement to the empty-schema Prisma diff. Apply once.
BEGIN;
-- Old business tables also store T as text, including rows with no personnel FK.
DO $$
DECLARE
  tab text;
BEGIN
  FOREACH tab IN ARRAY ARRAY['tenant_authz','regions','stores','tag_categories','tag_items',
    'tag_free_keywords','biz_tag_relations','tenant_rules','voice_memos','memo_cards',
    'inspection_sessions','inspection_cards','inspection_card_targets','action_items',
    'action_item_logs','notification_logs','system_audit_logs']
  LOOP
    EXECUTE format('ALTER TABLE public.%I ADD CONSTRAINT canonical_tenant CHECK (tenant_id = tenant_id::uuid::text)', tab);
  END LOOP;
END $$;

ALTER TABLE tenant_authz ADD CHECK (version >= 0 AND seed_version >= 0);
ALTER TABLE business_profiles
  ADD CHECK (access_status IN ('ACTIVE','LEAVING','DISABLED')),
  ADD CHECK (removed_at IS NULL OR access_status = 'DISABLED'),
  ADD CHECK (last_membership_version BETWEEN 1 AND 9007199254740991),
  ADD CHECK (last_admin_version BETWEEN 1 AND 9007199254740991);
ALTER TABLE permission_definitions
  ALTER COLUMN clients SET NOT NULL,
  ADD CHECK (cardinality(clients) > 0 AND clients <@ ARRAY['WEB','WECHAT_MINI','SERVER']),
  ADD CHECK (scope_kind IN ('SELF','TENANT','REGION','STORE','RESOURCE','DELEGATED'));
ALTER TABLE role_definitions
  ADD CHECK (revision >= 0 AND status IN ('ACTIVE','DISABLED')),
  ADD CHECK (deleted_at IS NULL OR status = 'DISABLED'),
  ADD CHECK (
    (kind = 'CUSTOM' AND builtin_code IS NULL) OR
    (status = 'ACTIVE' AND builtin_code IS NOT NULL AND (
      (kind = 'ADMIN' AND builtin_code = 'PRODUCT_ADMIN') OR
      (kind = 'PRESET' AND builtin_code IN ('PART_TIME','STAFF','MANAGER','SUPERVISOR','DIRECTOR'))
    ))
  );
ALTER TABLE member_grants
  ADD CHECK (revision >= 0 AND status IN ('ACTIVE','REVOKED')),
  ADD CHECK ((status = 'REVOKED') = (revoked_at IS NOT NULL));
CREATE UNIQUE INDEX one_active_grant ON member_grants(tenant_id,membership_id,role_id)
  WHERE status = 'ACTIVE';
ALTER TABLE grant_scopes
  ADD CHECK (purpose IN ('USE','ASSIGN')),
  ADD CHECK (
    (kind = 'TENANT' AND region_id IS NULL AND store_id IS NULL) OR
    (kind = 'REGION' AND region_id IS NOT NULL AND store_id IS NULL) OR
    (kind = 'STORE' AND store_id IS NOT NULL AND region_id IS NULL)
  ),
  ADD UNIQUE NULLS NOT DISTINCT (tenant_id,grant_id,purpose,kind,region_id,store_id);
ALTER TABLE delegated_roles
  ADD CHECK (kind IN ('ASSIGN','MANAGE') AND source_role_id <> target_role_id);
ALTER TABLE role_sessions
  ADD CHECK (context_version >= 0 AND authz_version >= 0),
  ADD CHECK (admin_version BETWEEN 1 AND 9007199254740991),
  ADD CHECK (session_ref ~ '^[0-9a-f]{64}$'),
  ADD CHECK (role_id IS NOT NULL OR grant_id IS NULL);
ALTER TABLE store_defaults
  ADD CHECK (revision >= 0),
  ADD CHECK ((assignee_membership_id IS NULL) = (assignee_name_snapshot IS NULL)),
  ADD CHECK ((reviewer_membership_id IS NULL) = (reviewer_name_snapshot IS NULL));
ALTER TABLE departures
  ADD CHECK (revision >= 0 AND mode IN ('NORMAL','EMERGENCY')),
  ADD CHECK (
    (status = 'OPEN' AND num_nonnulls(completed_by,completed_at,result) = 0) OR
    (status = 'DONE' AND num_nonnulls(completed_by,completed_at,result) = 3 AND result <> 'null'::jsonb)
  );
ALTER TABLE voice_memos ADD CHECK (
  num_nonnulls(handover_target_membership_id,handover_target_account_id,handover_target_name_snapshot) IN (0,3)
);
ALTER TABLE memo_cards ADD CHECK (
  num_nonnulls(handover_acked_by_membership_id,handover_acked_by_account_id,handover_acked_by_name_snapshot) IN (0,3)
);
ALTER TABLE inspection_cards
  ADD CHECK (num_nonnulls(assignee_membership_id,assignee_account_id,assignee_name_snapshot) IN (0,3));
ALTER TABLE system_audit_logs
  ADD CHECK (num_nonnulls(operator_membership_id,operator_account_id,operator_name_snapshot) IN (0,3)),
  ADD CHECK (context_version >= 0),
  ADD CHECK (idempotency_key IS NULL OR operator_membership_id IS NOT NULL),
  ADD CHECK (action <> 'TASK_CONFIRMED' OR (resource_type = 'CONFIRMATION' AND resource_id IS NOT NULL));
CREATE UNIQUE INDEX one_confirmation ON system_audit_logs(tenant_id,resource_id)
  WHERE action = 'TASK_CONFIRMED';
CREATE UNIQUE INDEX one_management_request ON system_audit_logs(tenant_id,operator_membership_id,action,idempotency_key)
  WHERE idempotency_key IS NOT NULL;

-- Only the dedicated NOLOGIN owner of the fixed initializer can insert
-- seed rows. Check both sides of an UPDATE so an edge cannot change owners.
CREATE FUNCTION protect_catalog() RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER
SET search_path = pg_catalog AS $$
DECLARE
  protected boolean := true;
BEGIN
  IF TG_TABLE_NAME = 'tenant_authz' THEN
    IF TG_OP = 'INSERT' AND NEW.seed_version = 0 THEN RETURN NEW; END IF;
    IF TG_OP = 'UPDATE' AND NEW.tenant_id = OLD.tenant_id AND NEW.version >= OLD.version THEN
      IF NEW.seed_version = OLD.seed_version THEN RETURN NEW; END IF;
      IF current_user = 'store_seed_owner' AND OLD.seed_version = 0 AND NEW.seed_version = 2 THEN
        RETURN NEW;
      END IF;
    END IF;
    RAISE EXCEPTION 'Protected tenant control' USING ERRCODE = '23514';
  ELSIF TG_TABLE_NAME = 'role_definitions' THEN
    protected := (TG_OP <> 'INSERT' AND OLD.kind <> 'CUSTOM')
              OR (TG_OP <> 'DELETE' AND NEW.kind <> 'CUSTOM');
  ELSIF TG_TABLE_NAME = 'role_permissions' THEN
    protected := EXISTS (
      SELECT FROM public.role_definitions r WHERE r.kind <> 'CUSTOM' AND (
        (TG_OP <> 'INSERT' AND (r.tenant_id,r.id) = (OLD.tenant_id,OLD.role_id)) OR
        (TG_OP <> 'DELETE' AND (r.tenant_id,r.id) = (NEW.tenant_id,NEW.role_id))
      )
    );
    IF TG_OP <> 'DELETE' AND NOT protected AND EXISTS (
      SELECT FROM public.permission_definitions WHERE tenant_id=NEW.tenant_id
        AND code=NEW.permission_code AND NOT configurable
    ) THEN
      RAISE EXCEPTION 'Administrator-only permission' USING ERRCODE = '23514';
    END IF;
  END IF;
  IF protected THEN
    IF current_user <> 'store_seed_owner' OR TG_OP <> 'INSERT' THEN
      RAISE EXCEPTION 'Protected catalog' USING ERRCODE = '23514';
    END IF;
    PERFORM 1 FROM public.tenant_authz WHERE tenant_id=NEW.tenant_id AND seed_version=0 FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'Seed closed' USING ERRCODE = '23514'; END IF;
  END IF;
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER protect_control BEFORE INSERT OR UPDATE OR DELETE ON tenant_authz
  FOR EACH ROW EXECUTE FUNCTION protect_catalog();
CREATE TRIGGER protect_permissions BEFORE INSERT OR UPDATE OR DELETE ON permission_definitions
  FOR EACH ROW EXECUTE FUNCTION protect_catalog();
CREATE TRIGGER protect_roles BEFORE INSERT OR UPDATE OR DELETE ON role_definitions
  FOR EACH ROW EXECUTE FUNCTION protect_catalog();
CREATE TRIGGER protect_role_permissions BEFORE INSERT OR UPDATE OR DELETE ON role_permissions
  FOR EACH ROW EXECUTE FUNCTION protect_catalog();

-- A session and an AI batch refer to a specific grant, never a replacement
-- grant. Revocation preserves the identity of historical rows.
CREATE FUNCTION check_identity_edge() RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER
SET search_path = pg_catalog AS $$
BEGIN
  IF TG_TABLE_NAME = 'member_grants' THEN
    IF EXISTS (SELECT FROM public.role_definitions WHERE tenant_id=NEW.tenant_id
               AND id=NEW.role_id AND kind='ADMIN') THEN
      RAISE EXCEPTION 'No local administrator grant' USING ERRCODE = '23514';
    END IF;
  ELSIF TG_TABLE_NAME = 'role_sessions' THEN
    IF NEW.role_id IS NULL THEN RETURN NULL; END IF;
    IF NEW.grant_id IS NULL THEN
      IF EXISTS (SELECT FROM public.role_definitions WHERE tenant_id=NEW.tenant_id
                 AND id=NEW.role_id AND kind='ADMIN') THEN RETURN NULL; END IF;
    ELSIF EXISTS (SELECT FROM public.member_grants WHERE tenant_id=NEW.tenant_id
        AND id=NEW.grant_id AND membership_id=NEW.membership_id AND role_id=NEW.role_id)
      THEN RETURN NULL;
    END IF;
    RAISE EXCEPTION 'Mismatched session grant' USING ERRCODE = '23514';
  ELSIF TG_TABLE_NAME IN ('voice_memos','inspection_sessions') THEN
    IF NOT EXISTS (SELECT FROM public.member_grants WHERE tenant_id=NEW.tenant_id
        AND id=NEW.ai_grant_id AND membership_id=NEW.ai_actor_membership_id AND role_id=NEW.ai_role_id)
    THEN RAISE EXCEPTION 'Mismatched AI grant' USING ERRCODE = '23514'; END IF;
  ELSE
    IF NOT EXISTS (SELECT FROM public.role_definitions WHERE tenant_id=NEW.tenant_id
        AND id=NEW.source_role_id AND kind='CUSTOM')
    THEN RAISE EXCEPTION 'Invalid delegation source' USING ERRCODE = '23514'; END IF;
    IF TG_TABLE_NAME = 'delegated_roles' THEN
      IF NOT EXISTS (SELECT FROM public.role_definitions WHERE tenant_id=NEW.tenant_id
          AND id=NEW.target_role_id AND (kind='CUSTOM' OR (kind='PRESET' AND NEW.kind='ASSIGN')))
      THEN RAISE EXCEPTION 'Invalid delegation target' USING ERRCODE = '23514'; END IF;
    ELSIF NOT EXISTS (SELECT FROM public.permission_definitions WHERE tenant_id=NEW.tenant_id
        AND code=NEW.permission_code AND configurable)
    THEN RAISE EXCEPTION 'Invalid delegated permission' USING ERRCODE = '23514'; END IF;
  END IF;
  RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER check_member_grants AFTER INSERT OR UPDATE ON member_grants
  FOR EACH ROW EXECUTE FUNCTION check_identity_edge();
CREATE CONSTRAINT TRIGGER check_role_sessions AFTER INSERT OR UPDATE ON role_sessions
  FOR EACH ROW EXECUTE FUNCTION check_identity_edge();
CREATE CONSTRAINT TRIGGER check_delegated_roles AFTER INSERT OR UPDATE ON delegated_roles
  FOR EACH ROW EXECUTE FUNCTION check_identity_edge();
CREATE CONSTRAINT TRIGGER check_delegated_permissions AFTER INSERT OR UPDATE ON delegated_permissions
  FOR EACH ROW EXECUTE FUNCTION check_identity_edge();
CREATE CONSTRAINT TRIGGER check_voice_memos AFTER INSERT OR UPDATE ON voice_memos
  FOR EACH ROW EXECUTE FUNCTION check_identity_edge();
CREATE CONSTRAINT TRIGGER check_inspection_sessions AFTER INSERT OR UPDATE ON inspection_sessions
  FOR EACH ROW EXECUTE FUNCTION check_identity_edge();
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
      (OLD.tenant_id <> NEW.tenant_id OR OLD.creator_membership_id <> NEW.creator_membership_id)))
  EXECUTE FUNCTION preserve_fixed_fields();
CREATE TRIGGER stable_inspection_input BEFORE UPDATE ON inspection_sessions FOR EACH ROW
  WHEN (OLD.submitted_inspect_mode IS DISTINCT FROM NEW.submitted_inspect_mode
    OR OLD.submitted_by_membership_id <> NEW.submitted_by_membership_id
    OR OLD.submitted_by_account_id <> NEW.submitted_by_account_id
    OR OLD.submitted_by_name_snapshot <> NEW.submitted_by_name_snapshot
    OR OLD.store_lifecycle_snapshot <> NEW.store_lifecycle_snapshot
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
  ELSIF (OLD.ai_actor_membership_id,OLD.ai_actor_account_id,OLD.ai_actor_name_snapshot,
         OLD.ai_role_id,OLD.ai_grant_id,OLD.ai_operation)
     <> (NEW.ai_actor_membership_id,NEW.ai_actor_account_id,NEW.ai_actor_name_snapshot,
         NEW.ai_role_id,NEW.ai_grant_id,NEW.ai_operation) THEN
    RAISE EXCEPTION 'Cannot replace an accepted AI batch identity' USING ERRCODE = '23514';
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

CREATE TRIGGER stable_profile BEFORE UPDATE ON business_profiles FOR EACH ROW
  WHEN ((OLD.tenant_id,OLD.membership_id,OLD.account_id) <> (NEW.tenant_id,NEW.membership_id,NEW.account_id)
    OR (OLD.removed_at IS NOT NULL AND OLD.removed_at IS DISTINCT FROM NEW.removed_at)
    OR NEW.last_membership_version < OLD.last_membership_version OR NEW.last_admin_version < OLD.last_admin_version)
  EXECUTE FUNCTION preserve_fixed_fields();
CREATE TRIGGER stable_invitation BEFORE UPDATE ON invitation_receipts FOR EACH ROW
  WHEN ((OLD.tenant_id,OLD.membership_id,OLD.account_id,OLD.invitation_id,OLD.granted_at)
     <> (NEW.tenant_id,NEW.membership_id,NEW.account_id,NEW.invitation_id,NEW.granted_at)
    OR (OLD.revoked_at IS NOT NULL AND OLD.revoked_at IS DISTINCT FROM NEW.revoked_at))
  EXECUTE FUNCTION preserve_fixed_fields();
CREATE TRIGGER stable_grant BEFORE UPDATE ON member_grants FOR EACH ROW
  WHEN ((OLD.tenant_id,OLD.id,OLD.membership_id,OLD.role_id) <> (NEW.tenant_id,NEW.id,NEW.membership_id,NEW.role_id)
    OR (OLD.revoked_at IS NOT NULL AND OLD.revoked_at IS DISTINCT FROM NEW.revoked_at))
  EXECUTE FUNCTION preserve_fixed_fields();
CREATE TRIGGER stable_session BEFORE UPDATE ON role_sessions FOR EACH ROW
  WHEN ((OLD.tenant_id,OLD.client_id,OLD.session_ref,OLD.membership_id) <>
        (NEW.tenant_id,NEW.client_id,NEW.session_ref,NEW.membership_id) OR NEW.context_version < OLD.context_version)
  EXECUTE FUNCTION preserve_fixed_fields();
CREATE TRIGGER stable_memo_input BEFORE UPDATE ON voice_memos FOR EACH ROW
  WHEN ((OLD.tenant_id,OLD.client_msg_id,OLD.creator_membership_id,OLD.creator_account_id,OLD.creator_name_snapshot,
         OLD.store_id,OLD.store_lifecycle_snapshot,OLD.content_text,OLD.image_urls)
     <> (NEW.tenant_id,NEW.client_msg_id,NEW.creator_membership_id,NEW.creator_account_id,NEW.creator_name_snapshot,
         NEW.store_id,NEW.store_lifecycle_snapshot,NEW.content_text,NEW.image_urls))
  EXECUTE FUNCTION preserve_fixed_fields();
CREATE TRIGGER stable_memo_extraction BEFORE UPDATE ON memo_cards FOR EACH ROW
  WHEN (OLD.extracted_entities IS DISTINCT FROM NEW.extracted_entities) EXECUTE FUNCTION preserve_fixed_fields();
CREATE TRIGGER stable_inspection_extraction BEFORE UPDATE ON inspection_cards FOR EACH ROW
  WHEN (OLD.extracted_entities IS DISTINCT FROM NEW.extracted_entities) EXECUTE FUNCTION preserve_fixed_fields();

-- Fixed data only. No client-supplied vectors, object names or dynamic SQL.
DO $$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname='store_seed_owner' AND NOT rolcanlogin
      AND NOT rolsuper AND NOT rolcreaterole AND NOT rolcreatedb AND NOT rolbypassrls)
    OR pg_has_role('rbac_runtime','store_seed_owner','MEMBER') THEN
    RAISE EXCEPTION 'Separate NOLOGIN seed owner required';
  END IF;
END $$;
GRANT USAGE ON SCHEMA public TO store_seed_owner;
GRANT SELECT, UPDATE(seed_version) ON public.tenant_authz TO store_seed_owner;
GRANT SELECT, INSERT ON public.permission_definitions,public.role_definitions,public.role_permissions,
  public.tag_categories,public.tag_items,public.tenant_rules TO store_seed_owner;

CREATE FUNCTION public.builtin_matrix_v2()
RETURNS TABLE(code text, name text, module text, clients text[], scope_kind text, configurable boolean, granted_to text[])
LANGUAGE sql IMMUTABLE SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $$
  VALUES
  -- BEGIN MATRIX (generated)
    ('region.read', '查看区域树', '组织与区域', ARRAY['WEB'], 'REGION', true, ARRAY['PRODUCT_ADMIN']),
    ('region.create', '新建区域', '组织与区域', ARRAY['WEB'], 'REGION', true, ARRAY['PRODUCT_ADMIN']),
    ('region.update', '修改区域资料', '组织与区域', ARRAY['WEB'], 'REGION', true, ARRAY['PRODUCT_ADMIN']),
    ('region.status', '启停区域', '组织与区域', ARRAY['WEB'], 'REGION', true, ARRAY['PRODUCT_ADMIN']),
    ('region.delete', '删除区域', '组织与区域', ARRAY['WEB'], 'REGION', true, ARRAY['PRODUCT_ADMIN']),
    ('store.read', '门店列表与数量', '门店', ARRAY['WEB'], 'STORE', true, ARRAY['PRODUCT_ADMIN']),
    ('store.create', '新建门店', '门店', ARRAY['WEB'], 'REGION', true, ARRAY['PRODUCT_ADMIN']),
    ('store.update', '修改资料和生命周期', '门店', ARRAY['WEB'], 'STORE', true, ARRAY['PRODUCT_ADMIN']),
    ('store.status', '启停门店', '门店', ARRAY['WEB'], 'STORE', true, ARRAY['PRODUCT_ADMIN']),
    ('store.move', '门店调区', '门店', ARRAY['WEB'], 'RESOURCE', true, ARRAY['PRODUCT_ADMIN']),
    ('store.default.read', '查看默认责任人', '门店', ARRAY['WEB'], 'STORE', true, ARRAY['PRODUCT_ADMIN']),
    ('store.default.update', '选人、替换或清空默认人', '门店', ARRAY['WEB'], 'STORE', true, ARRAY['PRODUCT_ADMIN']),
    ('member.read', '搜索有效企业成员', '人员与授权', ARRAY['WEB'], 'DELEGATED', true, ARRAY['PRODUCT_ADMIN']),
    ('grant.read', '查看授权与范围', '人员与授权', ARRAY['WEB'], 'DELEGATED', true, ARRAY['PRODUCT_ADMIN']),
    ('grant.create', '分配角色', '人员与授权', ARRAY['WEB'], 'DELEGATED', true, ARRAY['PRODUCT_ADMIN']),
    ('grant.update', '调整授权范围', '人员与授权', ARRAY['WEB'], 'DELEGATED', true, ARRAY['PRODUCT_ADMIN']),
    ('grant.revoke', '撤销授权', '人员与授权', ARRAY['WEB'], 'DELEGATED', true, ARRAY['PRODUCT_ADMIN']),
    ('role.read', '查角色、目录与配置', '角色权限', ARRAY['WEB'], 'DELEGATED', true, ARRAY['PRODUCT_ADMIN']),
    ('role.create', '创建自定义角色', '角色权限', ARRAY['WEB'], 'DELEGATED', true, ARRAY['PRODUCT_ADMIN']),
    ('role.copy', '复制业务角色', '角色权限', ARRAY['WEB'], 'DELEGATED', true, ARRAY['PRODUCT_ADMIN']),
    ('role.update', '修改自定义角色资料', '角色权限', ARRAY['WEB'], 'DELEGATED', true, ARRAY['PRODUCT_ADMIN']),
    ('role.disable', '停用或启用自定义角色', '角色权限', ARRAY['WEB'], 'DELEGATED', true, ARRAY['PRODUCT_ADMIN']),
    ('role.delete', '删除自定义角色', '角色权限', ARRAY['WEB'], 'DELEGATED', true, ARRAY['PRODUCT_ADMIN']),
    ('role.permissions.update', '修改角色权限', '角色权限', ARRAY['WEB'], 'DELEGATED', true, ARRAY['PRODUCT_ADMIN']),
    ('delegation.update', '配置委派', '角色权限', ARRAY['WEB'], 'TENANT', false, ARRAY['PRODUCT_ADMIN']),
    ('handover.preview', '查人员、余量与接任候选', '工作交接', ARRAY['WEB'], 'RESOURCE', true, ARRAY['PRODUCT_ADMIN']),
    ('handover.submit', '执行整批交接', '工作交接', ARRAY['WEB'], 'RESOURCE', true, ARRAY['PRODUCT_ADMIN']),
    ('departure.preview', '预览离职或检索原关系', '离职', ARRAY['WEB'], 'TENANT', true, ARRAY['PRODUCT_ADMIN']),
    ('departure.start', '开始办理离职', '离职', ARRAY['WEB'], 'TENANT', true, ARRAY['PRODUCT_ADMIN']),
    ('departure.complete', '完成离职', '离职', ARRAY['WEB'], 'TENANT', true, ARRAY['PRODUCT_ADMIN']),
    ('tag.read', '查看管理字典', '标签字典', ARRAY['WEB'], 'TENANT', true, ARRAY['PRODUCT_ADMIN']),
    ('tag.create', '新增标签', '标签字典', ARRAY['WEB'], 'TENANT', true, ARRAY['PRODUCT_ADMIN']),
    ('tag.update', '修改标签', '标签字典', ARRAY['WEB'], 'TENANT', true, ARRAY['PRODUCT_ADMIN']),
    ('tag.status', '启停标签', '标签字典', ARRAY['WEB'], 'TENANT', true, ARRAY['PRODUCT_ADMIN']),
    ('keyword.read', '查看自由词频次', '标签字典', ARRAY['WEB'], 'TENANT', true, ARRAY['PRODUCT_ADMIN']),
    ('keyword.promote', '自由词转标签', '标签字典', ARRAY['WEB'], 'TENANT', true, ARRAY['PRODUCT_ADMIN']),
    ('rule.read', '查看企业规则', '规则配置', ARRAY['WEB'], 'TENANT', true, ARRAY['PRODUCT_ADMIN']),
    ('rule.update', '保存企业规则', '规则配置', ARRAY['WEB'], 'TENANT', true, ARRAY['PRODUCT_ADMIN']),
    ('memo.create', '提交记事', '记事与交班', ARRAY['WECHAT_MINI'], 'STORE', true, ARRAY['PART_TIME','STAFF','MANAGER','SUPERVISOR','DIRECTOR']),
    ('memo.own.read', '查看本人记事', '记事与交班', ARRAY['WECHAT_MINI'], 'RESOURCE', true, ARRAY['PART_TIME','STAFF','MANAGER','SUPERVISOR','DIRECTOR']),
    ('memo.managed.read', '查看门店管理卡', '记事与交班', ARRAY['WECHAT_MINI'], 'RESOURCE', true, ARRAY['MANAGER','SUPERVISOR']),
    ('memo.handover.read', '查看交班板', '记事与交班', ARRAY['WECHAT_MINI'], 'RESOURCE', true, ARRAY['PART_TIME','STAFF','MANAGER']),
    ('memo.handover.assign', '指定交班接收人', '记事与交班', ARRAY['WECHAT_MINI'], 'STORE', true, ARRAY['PART_TIME','STAFF','MANAGER','SUPERVISOR','DIRECTOR']),
    ('memo.handover.ack', '标记交班已阅', '记事与交班', ARRAY['WECHAT_MINI'], 'RESOURCE', true, ARRAY['PART_TIME','STAFF','MANAGER']),
    ('memo.card.create', '手动归类或补卡', '记事与交班', ARRAY['WECHAT_MINI'], 'RESOURCE', true, ARRAY['PART_TIME','STAFF','MANAGER','SUPERVISOR','DIRECTOR']),
    ('memo.convert', '确认转待办', '记事与交班', ARRAY['WECHAT_MINI'], 'RESOURCE', true, ARRAY['PART_TIME','STAFF','MANAGER','SUPERVISOR','DIRECTOR']),
    ('inspection.create', '发起巡查', '巡查与评价', ARRAY['WECHAT_MINI'], 'STORE', true, ARRAY['SUPERVISOR']),
    ('inspection.read', '查看负责的巡查与汇总', '巡查与评价', ARRAY['WECHAT_MINI'], 'RESOURCE', true, ARRAY['SUPERVISOR']),
    ('inspection.received.read', '查看接任巡查与汇总', '巡查与评价', ARRAY['WECHAT_MINI'], 'RESOURCE', true, ARRAY['DIRECTOR']),
    ('inspection.card.create', '人工补巡查卡', '巡查与评价', ARRAY['WECHAT_MINI'], 'RESOURCE', true, ARRAY['SUPERVISOR','DIRECTOR']),
    ('inspection.card.update', '编辑待确认卡', '巡查与评价', ARRAY['WECHAT_MINI'], 'RESOURCE', true, ARRAY['SUPERVISOR','DIRECTOR']),
    ('inspection.card.discard', '剔除误拆卡', '巡查与评价', ARRAY['WECHAT_MINI'], 'RESOURCE', true, ARRAY['SUPERVISOR','DIRECTOR']),
    ('inspection.evaluate', '选择及确认评价对象', '巡查与评价', ARRAY['WECHAT_MINI'], 'RESOURCE', true, ARRAY['SUPERVISOR','DIRECTOR']),
    ('inspection.target.eligible', '被评价资格', '巡查与评价', ARRAY['WECHAT_MINI'], 'STORE', true, ARRAY['PART_TIME','STAFF','MANAGER']),
    ('inspection.confirm', '确认巡查及下发', '巡查与评价', ARRAY['WECHAT_MINI'], 'RESOURCE', true, ARRAY['SUPERVISOR','DIRECTOR']),
    ('action.read', '查看本人待办、详情和日志', '首页与待办', ARRAY['WECHAT_MINI'], 'RESOURCE', true, ARRAY['PART_TIME','STAFF','MANAGER','SUPERVISOR','DIRECTOR']),
    ('action.attention.read', '需我处理和跟进中', '首页与待办', ARRAY['WECHAT_MINI'], 'RESOURCE', true, ARRAY['SUPERVISOR']),
    ('action.rectify.execute', '提交整改', '整改', ARRAY['WECHAT_MINI'], 'RESOURCE', true, ARRAY['PART_TIME','STAFF','MANAGER','SUPERVISOR']),
    ('action.rectify.review', '验收通过或打回', '整改', ARRAY['WECHAT_MINI'], 'RESOURCE', true, ARRAY['MANAGER','SUPERVISOR','DIRECTOR']),
    ('action.prep.execute', '提交筹备结果', '新店筹备', ARRAY['WECHAT_MINI'], 'RESOURCE', true, ARRAY['PART_TIME','STAFF','MANAGER','SUPERVISOR']),
    ('action.prep.review', '复核通过或打回', '新店筹备', ARRAY['WECHAT_MINI'], 'RESOURCE', true, ARRAY['MANAGER','SUPERVISOR','DIRECTOR']),
    ('action.prep.complete', '直接完成筹备', '新店筹备', ARRAY['WECHAT_MINI'], 'RESOURCE', true, ARRAY['MANAGER','SUPERVISOR','DIRECTOR']),
    ('action.prep.close', '关闭筹备', '新店筹备', ARRAY['WECHAT_MINI'], 'RESOURCE', true, ARRAY['MANAGER','SUPERVISOR','DIRECTOR']),
    ('action.plan.execute', '承担计划执行资格', '行动计划', ARRAY['WECHAT_MINI'], 'RESOURCE', true, ARRAY['PART_TIME','STAFF','MANAGER','SUPERVISOR']),
    ('action.plan.progress', '追加计划进展', '行动计划', ARRAY['WECHAT_MINI'], 'RESOURCE', true, ARRAY['PART_TIME','STAFF','MANAGER','SUPERVISOR','DIRECTOR']),
    ('action.plan.review', '复盘并完成', '行动计划', ARRAY['WECHAT_MINI'], 'RESOURCE', true, ARRAY['SUPERVISOR','DIRECTOR']),
    ('action.plan.create', '新建下一轮', '行动计划', ARRAY['WECHAT_MINI'], 'RESOURCE', true, ARRAY['SUPERVISOR','DIRECTOR']),
    ('action.transfer', '转派执行职责', '转派与延期', ARRAY['WECHAT_MINI'], 'RESOURCE', true, ARRAY['SUPERVISOR']),
    ('action.received.transfer', '接任后转派执行职责', '转派与延期', ARRAY['WECHAT_MINI'], 'RESOURCE', true, ARRAY['DIRECTOR']),
    ('action.defer', '延期', '转派与延期', ARRAY['WECHAT_MINI'], 'RESOURCE', true, ARRAY['MANAGER','SUPERVISOR','DIRECTOR']),
    ('handover.assignee.receive', '接收整批执行职责', '交接接收资格', ARRAY['SERVER'], 'RESOURCE', true, ARRAY['MANAGER','SUPERVISOR']),
    ('handover.reviewer.receive', '接收整批复核职责', '交接接收资格', ARRAY['SERVER'], 'RESOURCE', true, ARRAY['SUPERVISOR','DIRECTOR']),
    ('handover.inspection.receive', '接收待确认巡查', '交接接收资格', ARRAY['SERVER'], 'RESOURCE', true, ARRAY['SUPERVISOR','DIRECTOR']),
    ('sop.task.receive', '承担建议执行资格', '建议池与统计', ARRAY['WECHAT_MINI'], 'RESOURCE', true, ARRAY['PART_TIME','STAFF','MANAGER','SUPERVISOR']),
    ('sop.read', '查建议池与历史', '建议池与统计', ARRAY['WECHAT_MINI'], 'RESOURCE', true, ARRAY['SUPERVISOR']),
    ('sop.frequency.read', '统计高频事件', '建议池与统计', ARRAY['WECHAT_MINI'], 'RESOURCE', true, ARRAY['SUPERVISOR']),
    ('sop.promote', '提报单条或高频建议', '建议池与统计', ARRAY['WECHAT_MINI'], 'RESOURCE', true, ARRAY['SUPERVISOR']),
    ('sop.review', '回填评审结果', '建议池与统计', ARRAY['WECHAT_MINI'], 'RESOURCE', true, ARRAY['SUPERVISOR']),
    ('sop.export', '导出摘要或文件', '建议池与统计', ARRAY['WECHAT_MINI'], 'RESOURCE', true, ARRAY['SUPERVISOR']),
    ('memo.ai.retry', '重试记事解析', 'AI与提醒', ARRAY['WECHAT_MINI'], 'RESOURCE', true, ARRAY['PART_TIME','STAFF','MANAGER','SUPERVISOR','DIRECTOR']),
    ('inspection.ai.retry', '重试巡查解析', 'AI与提醒', ARRAY['WECHAT_MINI'], 'RESOURCE', true, ARRAY['SUPERVISOR']),
    ('loss.alert.read', '查看报损预警', 'AI与提醒', ARRAY['WECHAT_MINI'], 'STORE', true, ARRAY['SUPERVISOR']),
    ('notification.read', '查看站内消息与未读数', 'AI与提醒', ARRAY['WECHAT_MINI'], 'RESOURCE', true, ARRAY['PART_TIME','STAFF','MANAGER','SUPERVISOR','DIRECTOR']),
    ('notification.mark', '标为已读', 'AI与提醒', ARRAY['WECHAT_MINI'], 'RESOURCE', true, ARRAY['PART_TIME','STAFF','MANAGER','SUPERVISOR','DIRECTOR'])
  -- END MATRIX
$$;
CREATE FUNCTION public.builtin_roles_v2()
RETURNS TABLE(builtin_code text, name text, kind text)
LANGUAGE sql IMMUTABLE SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $$
  VALUES
  -- BEGIN ROLES (generated)
    ('PRODUCT_ADMIN', '产品管理员', 'ADMIN'),
    ('PART_TIME', '兼职店员', 'PRESET'),
    ('STAFF', '店员', 'PRESET'),
    ('MANAGER', '店长', 'PRESET'),
    ('SUPERVISOR', '督导', 'PRESET'),
    ('DIRECTOR', '执行总监', 'PRESET')
  -- END ROLES
$$;

-- Compare sets in both directions. An extra edge is as invalid as a missing one.
CREATE FUNCTION public.verify_builtin_v2(t text) RETURNS boolean
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF EXISTS (
    WITH expected AS (SELECT code,name,module,clients,scope_kind,configurable FROM public.builtin_matrix_v2()),
    actual AS (SELECT code,name,module,clients,scope_kind,configurable FROM public.permission_definitions WHERE tenant_id=t)
    (TABLE expected EXCEPT TABLE actual) UNION ALL (TABLE actual EXCEPT TABLE expected)
  ) OR EXISTS (
    WITH expected AS (SELECT * FROM public.builtin_roles_v2()),
    actual AS (SELECT builtin_code,name,kind FROM public.role_definitions WHERE tenant_id=t AND kind<>'CUSTOM')
    (TABLE expected EXCEPT TABLE actual) UNION ALL (TABLE actual EXCEPT TABLE expected)
  ) OR EXISTS (
    WITH expected AS (SELECT code,unnest(granted_to) FROM public.builtin_matrix_v2()),
    actual AS (SELECT p.permission_code,r.builtin_code FROM public.role_permissions p
      JOIN public.role_definitions r ON r.tenant_id=p.tenant_id AND r.id=p.role_id
      WHERE p.tenant_id=t AND r.kind<>'CUSTOM')
    (TABLE expected EXCEPT TABLE actual) UNION ALL (TABLE actual EXCEPT TABLE expected)
  ) THEN
    RAISE EXCEPTION 'Invalid built-in definitions';
  END IF;
  RETURN true;
END $$;

CREATE FUNCTION public.seed_builtin_v2(t text) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  PERFORM 1 FROM public.tenant_authz WHERE tenant_id=t AND seed_version=0 FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Missing or already initialized tenant'; END IF;

  INSERT INTO public.permission_definitions(tenant_id,code,name,module,clients,scope_kind,configurable)
    SELECT t,code,name,module,clients,scope_kind,configurable FROM public.builtin_matrix_v2();
  INSERT INTO public.role_definitions(tenant_id,kind,builtin_code,name,status)
    SELECT t,kind,builtin_code,name,'ACTIVE' FROM public.builtin_roles_v2();
  INSERT INTO public.role_permissions(tenant_id,role_id,permission_code)
    SELECT t,r.id,m.code FROM public.builtin_matrix_v2() m
      JOIN public.role_definitions r ON r.tenant_id=t AND r.builtin_code=ANY(m.granted_to);

  INSERT INTO public.tenant_rules(id,tenant_id) VALUES(gen_random_uuid(),t);
  WITH dictionary(stream,code,name,labels) AS (VALUES
  ('A','HANDOVER','日常交接',ARRAY['班次交接','物资/备料提醒','临时通知','其他']),
  ('A','LOSS','报损与库存',ARRAY['操作破损','过期/变质报损','盘点差异','库存告急/缺货','下架品余量','其他']),
  ('A','EQUIPMENT','设备与现场异常',ARRAY['收银/IT 故障','制餐/冷链设备故障','水电/能耗异常','门店设施维修','其他']),
  ('A','PRODUCT','产品与动销反馈',ARRAY['新品顾客反馈','产品口味/品质','滞销/难卖','其他']),
  ('A','COMPLAINT','客诉反馈',ARRAY['食安/异物客诉','服务态度客诉','出餐/配送客诉','价格/活动客诉','其他']),
  ('A','PREP','新店筹备',ARRAY['物料/设备到货','跨部门对接','人员到岗/培训','开业活动筹备','其他']),
  ('A','OTHER','其他备忘',ARRAY['其他']),
  ('B','OPERATIONS','经营与成本',ARRAY['营收/客流异常','客单价/连带','会员转化','报损偏高','能耗/维修异常','排班/人效','其他']),
  ('B','INVENTORY','产品与库存',ARRAY['新品上架/推销','区域动销难易度','产品口味/品质','滞销/拟下架','下架清库','订货/缺货','其他']),
  ('B','SAFETY','标准与食安',ARRAY['效期/食安红线','先进先出(FIFO)','产品存储合规','周日清/卫生','设备维保','陈列规范','出餐/收银效率','SOP 执行偏差','其他']),
  ('B','PEOPLE','人员与梯队',ARRAY['工作状态/正向表扬','排班调度能力','团队带教','培训缺口','储备人才','人员稳定/流失风险','其他']),
  ('B','OPENING','新店开业支持',ARRAY['开业运营辅导','跨部门对接','招培进度','开业活动执行','其他']),
  ('B','OTHER','其他巡查事项',ARRAY['其他'])
  ), categories AS (
    INSERT INTO public.tag_categories(id,tenant_id,workstream,code,name)
      SELECT gen_random_uuid(),t,stream::public."Stream",code,name FROM dictionary
      RETURNING id,workstream,code
  )
  INSERT INTO public.tag_items(id,tenant_id,category_id,name,sort_order,is_default_other,counts_as_loss)
    SELECT gen_random_uuid(),t,c.id,label,position_no,label='其他',
      d.stream='A' AND d.code='LOSS' AND label IN ('操作破损','过期/变质报损')
    FROM categories c JOIN dictionary d ON c.workstream::text=d.stream AND c.code=d.code
    CROSS JOIN LATERAL unnest(d.labels) WITH ORDINALITY AS items(label,position_no);
  PERFORM public.verify_builtin_v2(t);
  UPDATE public.tenant_authz SET seed_version=2 WHERE tenant_id=t;
  RETURN true;
END $$;

REVOKE ALL ON FUNCTION public.builtin_matrix_v2(),public.builtin_roles_v2(),
  public.verify_builtin_v2(text),public.seed_builtin_v2(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.builtin_matrix_v2(),public.builtin_roles_v2(),
  public.verify_builtin_v2(text) TO store_seed_owner,rbac_runtime;
ALTER FUNCTION public.seed_builtin_v2(text) OWNER TO store_seed_owner;
GRANT EXECUTE ON FUNCTION public.seed_builtin_v2(text) TO rbac_runtime;
COMMIT;
BEGIN;
-- WX-03 subscription constraints
CREATE SEQUENCE public.wechat_request_sequence;
GRANT USAGE ON SEQUENCE public.wechat_request_sequence TO rbac_runtime;

ALTER TABLE wechat_subscription_receipts
  ADD CHECK (scene IN ('FOOD_SAFETY_DISPATCH','VERIFY_PENDING','OVERDUE_ALERT')),
  ADD CHECK (client_id <> '' AND app_id <> '' AND template_id <> ''),
  ADD CHECK (sequence > 0 AND context_version >= 0 AND check_count >= 0),
  ADD CHECK (status IN ('PREPARED','PENDING','ALLOWED','DENIED','UNKNOWN','SUPERSEDED')),
  ADD CONSTRAINT subscription_result_state CHECK ((status = 'PREPARED') = (result_hash IS NULL)),
  ADD CONSTRAINT subscription_session_state CHECK ((status IN ('PREPARED','PENDING')) = (session_ref IS NOT NULL));

ALTER TABLE wechat_subscription_preferences
  ADD CHECK (scene IN ('FOOD_SAFETY_DISPATCH','VERIFY_PENDING','OVERDUE_ALERT')),
  ADD CHECK (client_id <> '' AND app_id <> '' AND template_id <> '' AND sequence > 0),
  ADD CHECK (status IN ('PENDING','ALLOWED','DENIED','UNKNOWN')),
  ADD CHECK (status <> 'ALLOWED' OR binding_id IS NOT NULL);

ALTER TABLE notification_logs
  ADD CHECK (transient_retries >= 0 AND token_retries BETWEEN 0 AND 1),
  ADD CHECK (delivery_source IS NULL OR (channel = 'WECHAT_SUBSCRIBE'
    AND delivery_source IN ('REAL','SIMULATION','DISABLED'))),
  ADD CHECK (delivery_source IS DISTINCT FROM 'REAL' OR
    (client_id IS NOT NULL AND app_id IS NOT NULL AND template_id IS NOT NULL
      AND template_version IS NOT NULL AND preference_sequence IS NOT NULL AND preference_sequence > 0)),
  ADD CHECK (attempt_id IS NULL OR
    (delivery_source IS NOT DISTINCT FROM 'REAL' AND binding_id IS NOT NULL
      AND attempt_sequence IS NOT NULL AND attempt_sequence >= preference_sequence));

-- WX-03 personal receipt constraints
ALTER TABLE public.wechat_subscription_receipts ADD CONSTRAINT subscription_hashes
  CHECK (session_ref ~ '^[0-9a-f]{64}$' AND subject_hash ~ '^[0-9a-f]{64}$'
    AND result_hash ~ '^[0-9a-f]{64}$');

-- Historical, simulated and disabled events must never be promoted during retries.
CREATE TRIGGER immutable_notification_origin BEFORE UPDATE ON public.notification_logs
  FOR EACH ROW WHEN (OLD.delivery_source IS DISTINCT FROM NEW.delivery_source
    OR OLD.client_id IS DISTINCT FROM NEW.client_id OR OLD.app_id IS DISTINCT FROM NEW.app_id
    OR OLD.template_id IS DISTINCT FROM NEW.template_id OR OLD.template_version IS DISTINCT FROM NEW.template_version
    OR OLD.preference_sequence IS DISTINCT FROM NEW.preference_sequence
    OR (OLD.binding_id IS NOT NULL AND OLD.binding_id IS DISTINCT FROM NEW.binding_id))
  EXECUTE FUNCTION public.preserve_fixed_fields();
COMMIT;
