-- 仅在空白临时库执行，先应用 DDL 与 constraints.sql。
\set ON_ERROR_STOP on
\set tenant_id 00000000-0000-4000-8000-000000000001
\ir seed.sql
\ir seed.sql
\set tenant_id 00000000-0000-4000-8000-000000000002
\ir seed.sql
INSERT INTO business_profiles(tenant_id,membership_id,account_id,name_snapshot,access_status) VALUES
  ('00000000-0000-4000-8000-000000000001','00000000-0000-4000-8000-000000000101','00000000-0000-4000-8000-000000002001','甲','ACTIVE'),
  ('00000000-0000-4000-8000-000000000001','00000000-0000-4000-8000-000000000102','00000000-0000-4000-8000-000000002002','乙','ACTIVE'),
  ('00000000-0000-4000-8000-000000000001','00000000-0000-4000-8000-000000000103','00000000-0000-4000-8000-000000002003','丙','ACTIVE'),
  ('00000000-0000-4000-8000-000000000002','00000000-0000-4000-8000-000000000201','00000000-0000-4000-8000-000000002001','甲','ACTIVE'),
  ('00000000-0000-4000-8000-000000000002','00000000-0000-4000-8000-000000000202','00000000-0000-4000-8000-000000002002','乙','ACTIVE'),
  ('00000000-0000-4000-8000-000000000002','00000000-0000-4000-8000-000000000203','00000000-0000-4000-8000-000000002003','丙','ACTIVE');
DO $$
DECLARE
  region uuid := gen_random_uuid();
  store uuid := gen_random_uuid();
BEGIN
  ASSERT (SELECT count(*) FROM tenant_authz WHERE seed_version=3)=2;
  ASSERT (SELECT count(*) FROM permission_definitions)=166;
  ASSERT (SELECT count(*) FROM role_definitions)=12;
  ASSERT (SELECT count(*) FROM role_permissions)=326;
  ASSERT (SELECT count(*) FROM tag_categories) = 26;
  ASSERT (SELECT count(*) FROM tag_items) = 132;
  ASSERT (SELECT count(*) FROM tag_items WHERE is_default_other) = 26;
  ASSERT (SELECT count(*) FROM tenant_rules) = 2;
  ASSERT (SELECT count(*) FROM tag_items WHERE counts_as_loss) = 4;
  ASSERT NOT EXISTS (
    SELECT 1 FROM tag_items i JOIN tag_categories c ON (c.tenant_id,c.id)=(i.tenant_id,i.category_id)
    WHERE i.counts_as_loss IS DISTINCT FROM
      (c.workstream='A' AND c.code='LOSS' AND i.name IN ('操作破损','过期/变质报损'))
  );
  BEGIN
    UPDATE tag_items SET counts_as_loss=true WHERE is_default_other;
    RAISE EXCEPTION 'fallback counted as loss';
  EXCEPTION WHEN check_violation THEN NULL;
  END;
  INSERT INTO regions(id,tenant_id,path,name) VALUES(region,'00000000-0000-4000-8000-000000000001','/a/','A');
  BEGIN
    INSERT INTO stores(id,tenant_id,region_id,store_code,name,lifecycle_stage)
    VALUES(store,'00000000-0000-4000-8000-000000000002',region,'001','B','REGULAR');
    RAISE EXCEPTION 'cross-tenant reference accepted';
  EXCEPTION WHEN foreign_key_violation THEN NULL;
  END;
  INSERT INTO stores(id,tenant_id,region_id,store_code,name,lifecycle_stage)
  VALUES(store,'00000000-0000-4000-8000-000000000001',region,'001','A','REGULAR');
  INSERT INTO member_grants(tenant_id,id,membership_id,role_id,status) VALUES
    ('00000000-0000-4000-8000-000000000001','00000000-0000-4000-8000-000000000020','00000000-0000-4000-8000-000000000101',(SELECT id FROM role_definitions WHERE tenant_id='00000000-0000-4000-8000-000000000001' AND builtin_code='MANAGER'),'ACTIVE'),
    ('00000000-0000-4000-8000-000000000001','00000000-0000-4000-8000-000000000021','00000000-0000-4000-8000-000000000102',(SELECT id FROM role_definitions WHERE tenant_id='00000000-0000-4000-8000-000000000001' AND builtin_code='MANAGER'),'ACTIVE');
  INSERT INTO grant_scopes(tenant_id,grant_id,purpose,kind,store_id)
    SELECT tenant_id,id,'USE','STORE',store FROM member_grants;
  ASSERT (SELECT count(*) FROM grant_scopes WHERE store_id=store)=2;
  BEGIN
    DELETE FROM tag_items WHERE is_default_other;
    RAISE EXCEPTION 'default tag deleted';
  EXCEPTION WHEN check_violation THEN NULL;
  END;
  BEGIN
    UPDATE tag_items SET status='DISABLED' WHERE is_default_other;
    RAISE EXCEPTION 'default tag disabled';
  EXCEPTION WHEN check_violation THEN NULL;
  END;
END $$;

DO $$
DECLARE
  m1 constant uuid := '00000000-0000-4000-8000-000000000101';
  a1 constant uuid := '00000000-0000-4000-8000-000000002001';
  batch_role constant uuid := (SELECT id FROM role_definitions WHERE tenant_id='00000000-0000-4000-8000-000000000001' AND builtin_code='MANAGER');
  batch_grant constant uuid := '00000000-0000-4000-8000-000000000020';
  task uuid := gen_random_uuid();
  memo uuid := gen_random_uuid();
  card uuid := gen_random_uuid();
  store uuid := (SELECT id FROM stores WHERE tenant_id='00000000-0000-4000-8000-000000000001');
  category uuid := (SELECT id FROM tag_categories WHERE tenant_id='00000000-0000-4000-8000-000000000001' AND workstream='A' AND code='EQUIPMENT');
BEGIN
  INSERT INTO action_items(id,tenant_id,store_id,category_id,source_type,action_type,risk_level,
    title,description,creator_membership_id,creator_account_id,creator_name_snapshot,assignee_membership_id,assignee_account_id,assignee_name_snapshot,
    reviewer_membership_id,reviewer_account_id,reviewer_name_snapshot,original_deadline_at,deadline_at)
  VALUES(task,'00000000-0000-4000-8000-000000000001',store,category,'MANUAL','COMPLIANCE_FIX','NORMAL_ISSUE',
    '检查','检查',m1,a1,'甲',m1,a1,'甲',m1,a1,'甲',now(),now());
  INSERT INTO voice_memos(id,tenant_id,client_msg_id,store_id,store_lifecycle_snapshot,
    ai_role_id,ai_grant_id,ai_operation,ai_actor_membership_id,ai_actor_account_id,ai_actor_name_snapshot,
    creator_membership_id,creator_account_id,creator_name_snapshot,content_text,ai_status)
  VALUES(memo,'00000000-0000-4000-8000-000000000001','memo-action',store,'REGULAR',batch_role,batch_grant,'memo.create',m1,a1,'甲',
      m1,a1,'甲','设备故障','MANUAL');
  INSERT INTO memo_cards(id,tenant_id,category_id,risk_level,summary,memo_id,routing_target,is_manual_classified)
  VALUES(card,'00000000-0000-4000-8000-000000000001',category,'NORMAL_ISSUE','设备故障',memo,'STORE_ACTION',true);
  INSERT INTO action_items(id,tenant_id,store_id,category_id,source_type,source_id,action_type,risk_level,
    title,description,creator_membership_id,creator_account_id,creator_name_snapshot,assignee_membership_id,assignee_account_id,assignee_name_snapshot,
    reviewer_membership_id,reviewer_account_id,reviewer_name_snapshot,status)
  VALUES(gen_random_uuid(),'00000000-0000-4000-8000-000000000001',store,category,'MEMO',card,'COMPLIANCE_FIX','NORMAL_ISSUE',
    '设备','设备',m1,a1,'甲',m1,a1,'甲',m1,a1,'甲','DONE');
  BEGIN
    INSERT INTO action_items(id,tenant_id,store_id,category_id,source_type,source_id,action_type,risk_level,
      title,description,creator_membership_id,creator_account_id,creator_name_snapshot,assignee_membership_id,assignee_account_id,assignee_name_snapshot,
      reviewer_membership_id,reviewer_account_id,reviewer_name_snapshot)
    VALUES(gen_random_uuid(),'00000000-0000-4000-8000-000000000001',store,category,'MEMO',card,'COMPLIANCE_FIX','NORMAL_ISSUE',
      '重复','设备',m1,a1,'甲',m1,a1,'甲',m1,a1,'甲');
    RAISE EXCEPTION 'duplicate memo action accepted';
  EXCEPTION WHEN unique_violation THEN NULL;
  END;
  BEGIN
    UPDATE memo_cards SET extracted_entities='{"new":true}' WHERE id=card;
    RAISE EXCEPTION 'original classification overwritten';
  EXCEPTION WHEN check_violation THEN NULL;
  END;
  ASSERT (SELECT revision=0 FROM action_items WHERE id=task);
  ASSERT (SELECT free_keywords='[]'::jsonb FROM action_items WHERE id=task);
  UPDATE action_items SET free_keywords='["缺货","补货"]' WHERE id=task;
  ASSERT (SELECT revision=1 FROM action_items WHERE id=task);
  ASSERT (SELECT free_keywords='["缺货","补货"]'::jsonb FROM action_items WHERE id=task);
  BEGIN
    UPDATE action_items SET free_keywords='{}' WHERE id=task;
    RAISE EXCEPTION 'object accepted as keyword list';
  EXCEPTION WHEN check_violation THEN NULL;
  END;
  UPDATE action_items SET deadline_at=now()+interval '1 day' WHERE id=task;
  BEGIN
    UPDATE action_items SET original_deadline_at=deadline_at WHERE id=task;
    RAISE EXCEPTION 'original deadline overwritten';
  EXCEPTION WHEN check_violation THEN NULL;
  END;
  INSERT INTO notification_logs(id,tenant_id,membership_id,account_id,name_snapshot,channel,scene,biz_type,biz_id,biz_date,title)
  VALUES(gen_random_uuid(),'00000000-0000-4000-8000-000000000001',m1,a1,'甲','WECHAT_SUBSCRIBE','OVERDUE_ALERT','ACTION_ITEM',task,current_date,'提醒');
  BEGIN
    INSERT INTO notification_logs(id,tenant_id,membership_id,account_id,name_snapshot,channel,scene,biz_type,biz_id,biz_date,title)
    VALUES(gen_random_uuid(),'00000000-0000-4000-8000-000000000001',m1,a1,'甲','WECHAT_SUBSCRIBE','OVERDUE_ALERT','ACTION_ITEM',task,current_date,'重复');
    RAISE EXCEPTION 'duplicate notification accepted';
  EXCEPTION WHEN unique_violation THEN NULL;
  END;
  BEGIN
    INSERT INTO notification_logs(id,tenant_id,membership_id,account_id,name_snapshot,channel,scene,biz_type,biz_id,biz_date,title)
    VALUES(gen_random_uuid(),'00000000-0000-4000-8000-000000000001',m1,a1,'甲','WECHAT_SUBSCRIBE','REVIEW_DAY','ACTION_ITEM',task,current_date,'非白名单');
    RAISE EXCEPTION 'unapproved scene accepted';
  EXCEPTION WHEN check_violation THEN NULL;
  END;
END $$;

DO $$
DECLARE
  m1 constant uuid := '00000000-0000-4000-8000-000000000101';
  a1 constant uuid := '00000000-0000-4000-8000-000000002001';
  m2 constant uuid := '00000000-0000-4000-8000-000000000102';
  a2 constant uuid := '00000000-0000-4000-8000-000000002002';
  batch_role constant uuid := (SELECT id FROM role_definitions WHERE tenant_id='00000000-0000-4000-8000-000000000001' AND builtin_code='MANAGER');
  batch_grant constant uuid := '00000000-0000-4000-8000-000000000020';
  store uuid := (SELECT id FROM stores WHERE tenant_id='00000000-0000-4000-8000-000000000001');
  auto_id uuid := gen_random_uuid();
  manual_id uuid := gen_random_uuid();
  card_id uuid := gen_random_uuid();
BEGIN
  BEGIN
    UPDATE tenant_rules SET tag_limit=21 WHERE tenant_id='00000000-0000-4000-8000-000000000001';
    RAISE EXCEPTION 'tag limit above 20 accepted';
  EXCEPTION WHEN check_violation THEN NULL;
  END;
  INSERT INTO inspection_sessions(id,tenant_id,client_msg_id,store_id,store_lifecycle_snapshot,
    ai_role_id,ai_grant_id,ai_operation,ai_actor_membership_id,ai_actor_account_id,ai_actor_name_snapshot,
      submitted_by_membership_id,submitted_by_account_id,submitted_by_name_snapshot,supervisor_membership_id,supervisor_account_id,supervisor_name_snapshot,raw_text,
      submitted_inspect_mode,inspect_mode,ai_status)
  VALUES (auto_id,'00000000-0000-4000-8000-000000000001','auto',store,'REGULAR',batch_role,batch_grant,'inspection.create',m1,a1,'甲',
      m1,a1,'甲',m1,a1,'甲','检查',NULL,NULL,'FAILED'),
         (manual_id,'00000000-0000-4000-8000-000000000001','manual',store,'REGULAR',batch_role,batch_grant,'inspection.create',m1,a1,'甲',
      m1,a1,'甲',m1,a1,'甲','检查','REMOTE','REMOTE','PROCESSING');
  UPDATE inspection_sessions SET ai_status='PROCESSING',ai_retry_count=ai_retry_count+1
    WHERE id=auto_id AND tenant_id='00000000-0000-4000-8000-000000000001' AND ai_status='FAILED';
  ASSERT FOUND;
  UPDATE inspection_sessions SET ai_status='PROCESSING',ai_retry_count=ai_retry_count+1
    WHERE id=auto_id AND tenant_id='00000000-0000-4000-8000-000000000001' AND ai_status='FAILED';
  ASSERT NOT FOUND;
  UPDATE inspection_sessions SET inspect_mode='REMOTE',ai_status='PENDING_CONFIRM'
    WHERE id=auto_id AND ai_status='PROCESSING' AND ai_retry_count=1;
  ASSERT FOUND;
  BEGIN
    UPDATE inspection_sessions SET ai_actor_name_snapshot='另一人' WHERE id=auto_id;
    RAISE EXCEPTION 'AI actor replaced without retry';
  EXCEPTION WHEN check_violation THEN NULL;
  END;
  UPDATE inspection_sessions SET supervisor_membership_id=m2,supervisor_account_id=a2,supervisor_name_snapshot='乙' WHERE id=auto_id;
  -- 交接后原提交人的迟到确认必须无法命中当前负责人。
  UPDATE inspection_sessions SET ai_status='CONFIRMED',confirmed_at=now()
    WHERE tenant_id='00000000-0000-4000-8000-000000000001' AND id=auto_id AND supervisor_membership_id=m1
      AND ai_status='PENDING_CONFIRM';
  ASSERT NOT FOUND;
  ASSERT (SELECT ai_status='PENDING_CONFIRM' FROM inspection_sessions WHERE id=auto_id);
  ASSERT (SELECT revision=3 FROM inspection_sessions WHERE id=auto_id);
  ASSERT (SELECT submitted_inspect_mode IS NULL AND submitted_by_membership_id=m1
          AND inspect_mode='REMOTE' FROM inspection_sessions WHERE id=auto_id);
  ASSERT (SELECT submitted_inspect_mode='REMOTE' FROM inspection_sessions WHERE id=manual_id);
  BEGIN
    UPDATE inspection_sessions SET submitted_inspect_mode='REMOTE' WHERE id=auto_id;
    RAISE EXCEPTION 'original input overwritten';
  EXCEPTION WHEN check_violation THEN NULL;
  END;
  BEGIN
    UPDATE inspection_sessions SET inspect_mode=NULL WHERE id=manual_id;
    RAISE EXCEPTION 'manual choice overwritten';
  EXCEPTION WHEN check_violation THEN NULL;
  END;
  INSERT INTO notification_logs(id,tenant_id,membership_id,account_id,name_snapshot,channel,scene,biz_type,biz_id,biz_date,title)
  VALUES(gen_random_uuid(),'00000000-0000-4000-8000-000000000001',m1,a1,'甲','IN_APP','HANDOVER_ASSIGNED','MEMO_CARD',card_id,current_date,'交接');
  BEGIN
    INSERT INTO notification_logs(id,tenant_id,membership_id,account_id,name_snapshot,channel,scene,biz_type,biz_id,biz_date,title)
    VALUES(gen_random_uuid(),'00000000-0000-4000-8000-000000000001',m1,a1,'甲','WECHAT_SUBSCRIBE','HANDOVER_ASSIGNED','MEMO_CARD',card_id,current_date,'交接');
    RAISE EXCEPTION 'handover sent outside app';
  EXCEPTION WHEN check_violation THEN NULL;
  END;
END $$;

DO $$
DECLARE
  m1 constant uuid := '00000000-0000-4000-8000-000000000101';
  a1 constant uuid := '00000000-0000-4000-8000-000000002001';
  batch_role constant uuid := (SELECT id FROM role_definitions WHERE tenant_id='00000000-0000-4000-8000-000000000001' AND builtin_code='MANAGER');
  batch_grant constant uuid := '00000000-0000-4000-8000-000000000020';
  store uuid := (SELECT id FROM stores WHERE tenant_id='00000000-0000-4000-8000-000000000001');
  memo uuid := gen_random_uuid();
BEGIN
  INSERT INTO voice_memos(id,tenant_id,client_msg_id,store_id,store_lifecycle_snapshot,
    ai_role_id,ai_grant_id,ai_operation,ai_actor_membership_id,ai_actor_account_id,ai_actor_name_snapshot,
    creator_membership_id,creator_account_id,creator_name_snapshot,content_text,image_urls)
    VALUES(memo,'00000000-0000-4000-8000-000000000001','memo',store,'REGULAR',batch_role,batch_grant,'memo.create',m1,a1,'甲',
      m1,a1,'甲','原文','["a"]');
  UPDATE voice_memos SET ai_execution_started_at=clock_timestamp(),ai_attempt_count=1 WHERE id=memo;
  UPDATE voice_memos SET ai_attempt_count=2 WHERE id=memo;
  BEGIN
    UPDATE voice_memos SET ai_attempt_count=3 WHERE id=memo;
    RAISE EXCEPTION 'third round accepted';
  EXCEPTION WHEN check_violation THEN NULL;
  END;
  BEGIN
    UPDATE voice_memos SET ai_batch_started_at=now()+interval '1 hour' WHERE id=memo;
    RAISE EXCEPTION 'batch deadline extended';
  EXCEPTION WHEN check_violation THEN NULL;
  END;
  UPDATE voice_memos SET ai_status='FAILED',ai_error_msg='timeout' WHERE id=memo;
  BEGIN
    UPDATE voice_memos SET ai_status='PENDING' WHERE id=memo;
    RAISE EXCEPTION 'old batch reused';
  EXCEPTION WHEN check_violation THEN NULL;
  END;
  UPDATE voice_memos SET ai_status='PENDING',ai_retry_count=1 WHERE id=memo;
  ASSERT (SELECT ai_attempt_count=0 AND ai_execution_started_at IS NULL AND ai_error_msg IS NULL
    AND content_text='原文' AND image_urls='["a"]'::jsonb FROM voice_memos WHERE id=memo);
  INSERT INTO voice_memos(id,tenant_id,client_msg_id,store_id,store_lifecycle_snapshot,
    ai_role_id,ai_grant_id,ai_operation,ai_actor_membership_id,ai_actor_account_id,ai_actor_name_snapshot,
    creator_membership_id,creator_account_id,creator_name_snapshot,content_text,ai_batch_started_at)
    VALUES(gen_random_uuid(),'00000000-0000-4000-8000-000000000001','expired',store,'REGULAR',batch_role,batch_grant,'memo.create',m1,a1,'甲',
      m1,a1,'甲','排队',now()-interval '180 seconds');
  BEGIN
    UPDATE voice_memos SET ai_execution_started_at=clock_timestamp(),ai_attempt_count=1
      WHERE client_msg_id='expired';
    RAISE EXCEPTION 'expired job claimed';
  EXCEPTION WHEN check_violation THEN NULL;
  END;
  INSERT INTO inspection_sessions(id,tenant_id,client_msg_id,store_id,store_lifecycle_snapshot,
    ai_role_id,ai_grant_id,ai_operation,ai_actor_membership_id,ai_actor_account_id,ai_actor_name_snapshot,
    submitted_by_membership_id,submitted_by_account_id,submitted_by_name_snapshot,supervisor_membership_id,supervisor_account_id,supervisor_name_snapshot,raw_text,
    ai_batch_started_at,ai_execution_started_at,ai_attempt_count)
    VALUES(gen_random_uuid(),'00000000-0000-4000-8000-000000000001','late',store,'REGULAR',batch_role,batch_grant,'inspection.create',m1,a1,'甲',
      m1,a1,'甲',m1,a1,'甲','检查',
      now()-interval '130 seconds',now()-interval '120 seconds',1);
  BEGIN
    UPDATE inspection_sessions SET ai_status='PENDING_CONFIRM' WHERE client_msg_id='late';
    RAISE EXCEPTION 'expired result accepted';
  EXCEPTION WHEN check_violation THEN NULL;
  END;
  UPDATE inspection_sessions SET ai_status='FAILED' WHERE client_msg_id='late';
  UPDATE inspection_sessions SET ai_status='PROCESSING',ai_retry_count=1 WHERE client_msg_id='late';
  ASSERT (SELECT ai_attempt_count=0 AND ai_execution_started_at IS NULL AND raw_text='检查'
    FROM inspection_sessions WHERE client_msg_id='late');
END $$;

-- Use a rollback-only fixture to exercise historical tag names without
-- changing the seed dictionary used by subsequent checks.
BEGIN;
DO $$
DECLARE
  label tag_items%ROWTYPE;
  card uuid := gen_random_uuid();
  task uuid := gen_random_uuid();
BEGIN
  SELECT * INTO STRICT label FROM tag_items
    WHERE tenant_id = '00000000-0000-4000-8000-000000000001' AND NOT is_default_other ORDER BY id LIMIT 1;
  INSERT INTO biz_tag_relations(tenant_id,biz_type,biz_id,tag_item_id)
    VALUES ('00000000-0000-4000-8000-000000000001','MEMO_CARD',card,label.id);
  UPDATE tag_items SET name = '改名验证', status = 'DISABLED'
    WHERE tenant_id = '00000000-0000-4000-8000-000000000001' AND id = label.id;
  ASSERT (SELECT tag_name_snapshot = label.name FROM biz_tag_relations
          WHERE tenant_id = '00000000-0000-4000-8000-000000000001' AND biz_id = card);
  INSERT INTO biz_tag_relations(tenant_id,biz_type,biz_id,tag_item_id,tag_name_snapshot)
    SELECT tenant_id,'ACTION_ITEM',task,tag_item_id,tag_name_snapshot FROM biz_tag_relations
    WHERE tenant_id = '00000000-0000-4000-8000-000000000001' AND biz_id = card;
  ASSERT (SELECT tag_name_snapshot = label.name FROM biz_tag_relations
          WHERE tenant_id = '00000000-0000-4000-8000-000000000001' AND biz_id = task);
  BEGIN
    UPDATE biz_tag_relations SET tag_name_snapshot = NULL WHERE biz_id = card;
    RAISE EXCEPTION 'snapshot overwritten';
  EXCEPTION WHEN check_violation THEN NULL;
  END;
  BEGIN
    INSERT INTO biz_tag_relations(tenant_id,biz_type,biz_id,tag_item_id)
      VALUES ('00000000-0000-4000-8000-000000000002','INSPECTION_CARD',card,label.id);
    RAISE EXCEPTION 'cross-tenant snapshot accepted';
  EXCEPTION WHEN foreign_key_violation THEN NULL;
  END;
END $$;
ROLLBACK;

-- 同一人重复提交同一个创建请求仅一条，内容相同的新请求可独立创建。
BEGIN;
DO $$
DECLARE
  m1 constant uuid := '00000000-0000-4000-8000-000000000101';
  a1 constant uuid := '00000000-0000-4000-8000-000000002001';
  m2 constant uuid := '00000000-0000-4000-8000-000000000102';
  a2 constant uuid := '00000000-0000-4000-8000-000000002002';
  m3 constant uuid := '00000000-0000-4000-8000-000000000103';
  a3 constant uuid := '00000000-0000-4000-8000-000000002003';
  task action_items%ROWTYPE;
  msg uuid := gen_random_uuid();
  other_store uuid := gen_random_uuid();
  other_region uuid := gen_random_uuid();
BEGIN
  INSERT INTO action_items(id,tenant_id,store_id,category_id,source_type,action_type,
    risk_level,title,description,creator_membership_id,creator_account_id,creator_name_snapshot,assignee_membership_id,assignee_account_id,
    assignee_name_snapshot,reviewer_membership_id,reviewer_account_id,reviewer_name_snapshot,deadline_at,original_deadline_at,
    client_msg_id,create_payload_hash)
    VALUES(gen_random_uuid(),'00000000-0000-4000-8000-000000000001',(SELECT id FROM stores WHERE tenant_id='00000000-0000-4000-8000-000000000001' LIMIT 1),
      (SELECT id FROM tag_categories WHERE tenant_id='00000000-0000-4000-8000-000000000001' AND workstream='B' LIMIT 1),
      'MANUAL','ACTION_PLAN','NEUTRAL','套餐推广','第二轮',m2,a2,'乙',m1,a1,'甲',
      m2,a2,'乙',now(),now(),msg,repeat('a',64))
    RETURNING * INTO task;
  UPDATE action_items SET deadline_at = now()+interval '1 day', defer_count=1,
    assignee_membership_id=m3,assignee_account_id=a3, assignee_name_snapshot='丙' WHERE id=task.id;
  BEGIN
    UPDATE action_items SET client_msg_id=gen_random_uuid() WHERE id=task.id;
    RAISE EXCEPTION 'creation key changed';
  EXCEPTION WHEN check_violation THEN NULL;
  END;
  BEGIN
    UPDATE action_items SET create_payload_hash=repeat('b',64) WHERE id=task.id;
    RAISE EXCEPTION 'creation payload changed';
  EXCEPTION WHEN check_violation THEN NULL;
  END;
  BEGIN
    UPDATE action_items SET creator_membership_id=m1,creator_account_id=a1 WHERE id=task.id;
    RAISE EXCEPTION 'creation key reassigned';
  EXCEPTION WHEN check_violation THEN NULL;
  END;
  BEGIN
    UPDATE action_items SET source_id=gen_random_uuid() WHERE id=task.id;
    RAISE EXCEPTION 'creation linked to another plan';
  EXCEPTION WHEN check_violation THEN NULL;
  END;
  BEGIN
    UPDATE action_items SET action_type='NEW_STORE_PREP' WHERE id=task.id;
    RAISE EXCEPTION 'plan receipt accepted on prep';
  EXCEPTION WHEN check_violation THEN NULL;
  END;
  task.id := gen_random_uuid();
  BEGIN
    INSERT INTO action_items SELECT task.*;
    RAISE EXCEPTION 'duplicate submission accepted';
  EXCEPTION WHEN unique_violation THEN NULL;
  END;
  task.client_msg_id := gen_random_uuid();
  INSERT INTO action_items SELECT task.*;
  task.id := gen_random_uuid();
  task.client_msg_id := msg;
  task.creator_membership_id := m3;
  task.creator_account_id := a3;
  task.creator_name_snapshot := '丙';
  INSERT INTO action_items SELECT task.*;
  BEGIN
    task.id := gen_random_uuid();
    task.client_msg_id := gen_random_uuid();
    task.create_payload_hash := NULL;
    INSERT INTO action_items SELECT task.*;
    RAISE EXCEPTION 'incomplete receipt accepted';
  EXCEPTION WHEN check_violation THEN NULL;
  END;
  INSERT INTO regions(id,tenant_id,path,name) VALUES(other_region,'00000000-0000-4000-8000-000000000002','/b/','B');
  INSERT INTO stores(id,tenant_id,region_id,store_code,name,lifecycle_stage)
    VALUES(other_store,'00000000-0000-4000-8000-000000000002',other_region,'002','B','REGULAR');
  task.id := gen_random_uuid();
  task.tenant_id := '00000000-0000-4000-8000-000000000002';
  task.store_id := other_store;
  task.category_id := (SELECT id FROM tag_categories WHERE tenant_id='00000000-0000-4000-8000-000000000002' AND workstream='B' LIMIT 1);
  task.creator_membership_id := '00000000-0000-4000-8000-000000000202';
  task.creator_account_id := a2;
  task.creator_name_snapshot := '乙';
  task.assignee_membership_id := '00000000-0000-4000-8000-000000000201';
  task.reviewer_membership_id := '00000000-0000-4000-8000-000000000202';
  task.client_msg_id := msg;
  task.create_payload_hash := repeat('a',64);
  INSERT INTO action_items SELECT task.*;
  ASSERT (SELECT count(*)=3 FROM action_items WHERE client_msg_id=msg);
END $$;
ROLLBACK;

-- 先提报客诉，再转整改。直接待办和 SOP 分别关联，历史快照不可变。
BEGIN;
DO $$
DECLARE
  m1 constant uuid := '00000000-0000-4000-8000-000000000101';
  a1 constant uuid := '00000000-0000-4000-8000-000000002001';
  m2 constant uuid := '00000000-0000-4000-8000-000000000102';
  a2 constant uuid := '00000000-0000-4000-8000-000000002002';
  batch_role constant uuid := (SELECT id FROM role_definitions WHERE tenant_id='00000000-0000-4000-8000-000000000001' AND builtin_code='MANAGER');
  batch_grant constant uuid := '00000000-0000-4000-8000-000000000020';
  store uuid := (SELECT id FROM stores WHERE tenant_id='00000000-0000-4000-8000-000000000001' LIMIT 1);
  category uuid := (SELECT id FROM tag_categories WHERE tenant_id='00000000-0000-4000-8000-000000000001' AND workstream='A' AND code='COMPLAINT');
  memo uuid := gen_random_uuid();
  card uuid := gen_random_uuid();
  fix uuid := gen_random_uuid();
  sop action_items%ROWTYPE;
  snapshot jsonb := jsonb_build_object(
    'from', now(), 'to', now(), 'store_count', 1, 'hit_count', 1, 'tags', '[]'::jsonb,
    'sources', jsonb_build_array(jsonb_build_object('biz_type','MEMO_CARD','biz_id',card,
      'store_id',store,'occurred_at',now())));
BEGIN
  INSERT INTO voice_memos(id,tenant_id,client_msg_id,store_id,store_lifecycle_snapshot,
    ai_role_id,ai_grant_id,ai_operation,ai_actor_membership_id,ai_actor_account_id,ai_actor_name_snapshot,
    creator_membership_id,creator_account_id,creator_name_snapshot,content_text,ai_status)
    VALUES(memo,'00000000-0000-4000-8000-000000000001','sop-memo',store,'REGULAR',batch_role,batch_grant,'memo.create',m1,a1,'甲',
      m1,a1,'甲','出餐慢','MANUAL');
  INSERT INTO memo_cards(id,tenant_id,category_id,risk_level,summary,memo_id,routing_target,is_manual_classified)
    VALUES(card,'00000000-0000-4000-8000-000000000001',category,'NORMAL_ISSUE','出餐慢',memo,'STORE_ACTION',true);
  INSERT INTO action_items(id,tenant_id,store_id,category_id,source_type,action_type,risk_level,
    title,description,creator_membership_id,creator_account_id,creator_name_snapshot,assignee_membership_id,assignee_account_id,assignee_name_snapshot,
    reviewer_membership_id,reviewer_account_id,reviewer_name_snapshot,sop_snapshot)
    VALUES(gen_random_uuid(),'00000000-0000-4000-8000-000000000001',store,category,'MANUAL','SOP_SUGGESTION','NEUTRAL',
      '出餐','出餐流程',m2,a2,'乙',m2,a2,'乙',m2,a2,'乙',snapshot)
    RETURNING * INTO sop;
  UPDATE memo_cards SET promoted_sop_id=sop.id WHERE id=card;
  INSERT INTO action_items(id,tenant_id,store_id,category_id,source_type,source_id,action_type,risk_level,
    title,description,creator_membership_id,creator_account_id,creator_name_snapshot,assignee_membership_id,assignee_account_id,assignee_name_snapshot,
    reviewer_membership_id,reviewer_account_id,reviewer_name_snapshot)
    VALUES(fix,'00000000-0000-4000-8000-000000000001',store,category,'MEMO',card,'COMPLIANCE_FIX','NORMAL_ISSUE',
      '整改','整改',m2,a2,'乙',m1,a1,'甲',m2,a2,'乙');
  UPDATE memo_cards SET action_item_id=fix WHERE id=card;
  ASSERT (SELECT promoted_sop_id=sop.id AND sop_snapshot IS NULL FROM action_items WHERE id=fix);
  ASSERT (SELECT promoted_sop_id=sop.id AND action_item_id=fix FROM memo_cards WHERE id=card);
  BEGIN
    UPDATE action_items SET sop_snapshot=NULL WHERE id=sop.id;
    RAISE EXCEPTION 'snapshot cleared';
  EXCEPTION WHEN check_violation THEN NULL;
  END;
  sop.id := gen_random_uuid();
  BEGIN
    sop.sop_snapshot := snapshot || '{"hit_count":2}'::jsonb;
    INSERT INTO action_items SELECT sop.*;
    RAISE EXCEPTION 'incorrect event count accepted';
  EXCEPTION WHEN check_violation THEN NULL;
  END;
  BEGIN
    sop.sop_snapshot := snapshot || '{"store_count":2}'::jsonb;
    INSERT INTO action_items SELECT sop.*;
    RAISE EXCEPTION 'incorrect store count accepted';
  EXCEPTION WHEN check_violation THEN NULL;
  END;
END $$;
ROLLBACK;


-- 一账号两次任职，邀请必须绑定本次任职和正确账号。
BEGIN;
DO $$
DECLARE
  company_a text := gen_random_uuid()::text;
  company_b text := gen_random_uuid()::text;
  employee uuid := gen_random_uuid();
  m1 uuid := gen_random_uuid();
  m2 uuid := gen_random_uuid();
  m3 uuid := gen_random_uuid();
  invitation uuid := gen_random_uuid();
BEGIN
  INSERT INTO tenant_authz(tenant_id) VALUES (company_a),(company_b);
  INSERT INTO business_profiles(tenant_id,membership_id,account_id,name_snapshot,access_status)
    VALUES (company_a,m1,employee,'甲','DISABLED'),(company_a,m2,employee,'甲','ACTIVE'),
           (company_b,m3,employee,'甲','ACTIVE');
  BEGIN
    INSERT INTO invitation_receipts(tenant_id,membership_id,account_id,invitation_id)
      VALUES (company_b,m1,employee,invitation);
    RAISE EXCEPTION 'cross-tenant profile accepted';
  EXCEPTION WHEN foreign_key_violation THEN NULL;
  END;
  BEGIN
    INSERT INTO invitation_receipts(tenant_id,membership_id,account_id,invitation_id)
      VALUES (company_a,m1,gen_random_uuid(),invitation);
    RAISE EXCEPTION 'wrong account accepted';
  EXCEPTION WHEN foreign_key_violation THEN NULL;
  END;
  INSERT INTO invitation_receipts(tenant_id,membership_id,account_id,invitation_id)
    VALUES (company_a,m1,employee,invitation), (company_b,m3,employee,invitation);
  UPDATE invitation_receipts SET revoked_at=now() WHERE tenant_id=company_a AND membership_id=m1;
  INSERT INTO invitation_receipts(tenant_id,membership_id,account_id,invitation_id)
    VALUES (company_a,m1,employee,invitation) ON CONFLICT DO NOTHING;
  ASSERT (SELECT count(*) FROM invitation_receipts WHERE account_id=employee)=2;
  ASSERT (SELECT revoked_at IS NOT NULL FROM invitation_receipts WHERE membership_id=m1);
  ASSERT (SELECT revoked_at IS NULL FROM invitation_receipts WHERE membership_id=m3);
  BEGIN
    INSERT INTO invitation_receipts(tenant_id,membership_id,account_id,invitation_id)
      VALUES (company_a,m2,employee,invitation);
    RAISE EXCEPTION 'invitation reused by new membership';
  EXCEPTION WHEN unique_violation THEN NULL;
  END;
  BEGIN
    UPDATE invitation_receipts SET revoked_at=NULL WHERE membership_id=m1;
    RAISE EXCEPTION 'receipt restored';
  EXCEPTION WHEN check_violation THEN NULL;
  END;
END $$;
ROLLBACK;

-- 保护触发器以调用者身份判断。测试夹具以外不允许创建或改写内置边。
BEGIN;
DO $$
DECLARE
  t constant text := '00000000-0000-4000-8000-000000000001';
  manager constant uuid := (SELECT id FROM role_definitions WHERE tenant_id='00000000-0000-4000-8000-000000000001' AND builtin_code='MANAGER');
  admin_role constant uuid := (SELECT id FROM role_definitions WHERE tenant_id='00000000-0000-4000-8000-000000000001' AND builtin_code='PRODUCT_ADMIN');
  employee constant uuid := '00000000-0000-4000-8000-000000000101';
  custom_role uuid := gen_random_uuid();
BEGIN
  INSERT INTO role_definitions(tenant_id,id,kind,name,status) VALUES(t,custom_role,'CUSTOM','副本','ACTIVE');
  INSERT INTO role_permissions VALUES(t,custom_role,'memo.create');
  BEGIN
    UPDATE role_permissions SET role_id=custom_role WHERE tenant_id=t AND role_id=manager;
    RAISE EXCEPTION 'builtin edge moved';
  EXCEPTION WHEN check_violation THEN NULL;
  END;
  BEGIN
    DELETE FROM role_permissions WHERE tenant_id=t AND role_id=manager;
    RAISE EXCEPTION 'builtin edge removed';
  EXCEPTION WHEN check_violation THEN NULL;
  END;
  BEGIN
    INSERT INTO role_permissions VALUES(t,custom_role,'delegation.update');
    RAISE EXCEPTION 'admin-only operation assigned to custom role';
  EXCEPTION WHEN check_violation THEN NULL;
  END;
  BEGIN
    INSERT INTO member_grants(tenant_id,membership_id,role_id,status) VALUES(t,employee,admin_role,'ACTIVE');
    RAISE EXCEPTION 'administrator granted locally';
  EXCEPTION WHEN check_violation THEN NULL;
  END;
  INSERT INTO role_sessions(tenant_id,client_id,session_ref,membership_id,role_id,expires_at)
    VALUES(t,'cli_00000000000040008000000000000001',repeat('a',64),employee,admin_role,now()+interval '1 day');
  INSERT INTO delegated_roles(tenant_id,source_role_id,target_role_id,kind)
    VALUES (t,custom_role,manager,'ASSIGN');
  INSERT INTO delegated_permissions VALUES(t,custom_role,'memo.create');
  BEGIN
    INSERT INTO delegated_permissions VALUES(t,custom_role,'delegation.update');
    RAISE EXCEPTION 'admin-only delegation accepted';
  EXCEPTION WHEN check_violation THEN NULL;
  END;
  BEGIN
    INSERT INTO delegated_roles(tenant_id,source_role_id,target_role_id,kind)
      VALUES (t,custom_role,manager,'MANAGE');
    RAISE EXCEPTION 'preset editable via delegation';
  EXCEPTION WHEN check_violation THEN NULL;
  END;
  BEGIN
    INSERT INTO delegated_roles(tenant_id,source_role_id,target_role_id,kind)
      VALUES (t,manager,custom_role,'ASSIGN');
    RAISE EXCEPTION 'preset acquired delegation';
  EXCEPTION WHEN check_violation THEN NULL;
  END;
  BEGIN
    INSERT INTO delegated_roles(tenant_id,source_role_id,target_role_id,kind)
      VALUES (t,custom_role,admin_role,'ASSIGN');
    RAISE EXCEPTION 'delegation to ADMIN accepted';
  EXCEPTION WHEN check_violation THEN NULL;
  END;
END $$;
ROLLBACK;

-- WX-03: per-template identity, association and consent invariants.
BEGIN;
DO $$
DECLARE
  t text := '00000000-0000-4000-8000-000000000001';
  m uuid := '00000000-0000-4000-8000-000000000101';
  req uuid := gen_random_uuid();
  seq bigint := nextval('wechat_request_sequence');
BEGIN
  INSERT INTO wechat_subscription_receipts(id,tenant_id,membership_id,client_id,app_id,
    request_id,sequence,session_ref,context_version,subject_hash,scene,template_id,expires_at)
  VALUES(gen_random_uuid(),t,m,'client','app',req,seq,repeat('a',64),1,repeat('b',64),
    'OVERDUE_ALERT','example',now()+interval '1 minute');
  BEGIN
    UPDATE wechat_subscription_receipts SET scene='REVIEW_DAY' WHERE request_id=req;
    RAISE EXCEPTION 'non-subscription scene accepted';
  EXCEPTION WHEN check_violation THEN NULL;
  END;
  BEGIN
    UPDATE wechat_subscription_receipts SET membership_id='00000000-0000-4000-8000-000000000201' WHERE request_id=req;
    RAISE EXCEPTION 'foreign membership accepted';
  EXCEPTION WHEN foreign_key_violation THEN NULL;
  END;
  INSERT INTO wechat_subscription_preferences(tenant_id,membership_id,client_id,app_id,scene,template_id,sequence,status)
  VALUES(t,m,'client','app','OVERDUE_ALERT','example',seq,'PENDING');
  BEGIN
    UPDATE wechat_subscription_preferences SET status='ALLOWED' WHERE tenant_id=t;
    RAISE EXCEPTION 'unbound approval accepted';
  EXCEPTION WHEN check_violation THEN NULL;
  END;
  BEGIN
    UPDATE wechat_subscription_preferences SET scene='DUE_SOON' WHERE tenant_id=t;
    RAISE EXCEPTION 'inbox preference accepted';
  EXCEPTION WHEN check_violation THEN NULL;
  END;
  BEGIN
    UPDATE notification_logs SET delivery_source='REAL',client_id='client',app_id='app',
      template_id='example',template_version='v1',preference_sequence=seq WHERE channel='WECHAT_SUBSCRIBE';
    RAISE EXCEPTION 'unsourced event promoted';
  EXCEPTION WHEN check_violation THEN NULL;
  END;
END $$;
ROLLBACK;
