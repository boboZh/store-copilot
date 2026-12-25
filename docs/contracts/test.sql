-- 仅在空白临时库执行，先应用 DDL 与 constraints.sql。
\set ON_ERROR_STOP on
\set tenant_id test_a
\ir seed.sql
\ir seed.sql
\set tenant_id test_b
\ir seed.sql
DO $$
DECLARE
  region uuid := gen_random_uuid();
  store uuid := gen_random_uuid();
BEGIN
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
  INSERT INTO regions(id,tenant_id,path,name) VALUES(region,'test_a','/a/','A');
  BEGIN
    INSERT INTO stores(id,tenant_id,region_id,store_code,name,lifecycle_stage)
    VALUES(store,'test_b',region,'001','B','REGULAR');
    RAISE EXCEPTION 'cross-tenant reference accepted';
  EXCEPTION WHEN foreign_key_violation THEN NULL;
  END;
  INSERT INTO stores(id,tenant_id,region_id,store_code,name,lifecycle_stage)
  VALUES(store,'test_a',region,'001','A','REGULAR');
  INSERT INTO user_store_roles(id,tenant_id,store_id,user_id,user_name_snapshot,role_code)
  VALUES(gen_random_uuid(),'test_a',store,'u1','甲','MANAGER');
  BEGIN
    INSERT INTO user_store_roles(id,tenant_id,store_id,user_id,user_name_snapshot,role_code)
    VALUES(gen_random_uuid(),'test_a',store,'u2','乙','MANAGER');
    RAISE EXCEPTION 'second manager accepted';
  EXCEPTION WHEN unique_violation THEN NULL;
  END;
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
  task uuid := gen_random_uuid();
  memo uuid := gen_random_uuid();
  card uuid := gen_random_uuid();
  store uuid := (SELECT id FROM stores WHERE tenant_id='test_a');
  category uuid := (SELECT id FROM tag_categories WHERE tenant_id='test_a' AND workstream='A' AND code='EQUIPMENT');
BEGIN
  INSERT INTO action_items(id,tenant_id,store_id,category_id,source_type,action_type,risk_level,
    title,description,creator_user_id,creator_name_snapshot,assignee_user_id,assignee_name_snapshot,
    reviewer_user_id,reviewer_name_snapshot,original_deadline_at,deadline_at)
  VALUES(task,'test_a',store,category,'MANUAL','COMPLIANCE_FIX','NORMAL_ISSUE',
    '检查','检查','u1','甲','u1','甲','u1','甲',now(),now());
  INSERT INTO voice_memos(id,tenant_id,client_msg_id,store_id,store_lifecycle_snapshot,
    creator_user_id,creator_name_snapshot,content_text,ai_status)
  VALUES(memo,'test_a','memo-action',store,'REGULAR','u1','甲','设备故障','MANUAL');
  INSERT INTO memo_cards(id,tenant_id,category_id,risk_level,summary,memo_id,routing_target,is_manual_classified)
  VALUES(card,'test_a',category,'NORMAL_ISSUE','设备故障',memo,'STORE_ACTION',true);
  INSERT INTO action_items(id,tenant_id,store_id,category_id,source_type,source_id,action_type,risk_level,
    title,description,creator_user_id,creator_name_snapshot,assignee_user_id,assignee_name_snapshot,
    reviewer_user_id,reviewer_name_snapshot,status)
  VALUES(gen_random_uuid(),'test_a',store,category,'MEMO',card,'COMPLIANCE_FIX','NORMAL_ISSUE',
    '设备','设备','u1','甲','u1','甲','u1','甲','DONE');
  BEGIN
    INSERT INTO action_items(id,tenant_id,store_id,category_id,source_type,source_id,action_type,risk_level,
      title,description,creator_user_id,creator_name_snapshot,assignee_user_id,assignee_name_snapshot,
      reviewer_user_id,reviewer_name_snapshot)
    VALUES(gen_random_uuid(),'test_a',store,category,'MEMO',card,'COMPLIANCE_FIX','NORMAL_ISSUE',
      '重复','设备','u1','甲','u1','甲','u1','甲');
    RAISE EXCEPTION 'duplicate memo action accepted';
  EXCEPTION WHEN unique_violation THEN NULL;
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
  INSERT INTO notification_logs(id,tenant_id,user_id,channel,scene,biz_type,biz_id,biz_date,title)
  VALUES(gen_random_uuid(),'test_a','u1','WECHAT_SUBSCRIBE','OVERDUE_ALERT','ACTION_ITEM',task,current_date,'提醒');
  BEGIN
    INSERT INTO notification_logs(id,tenant_id,user_id,channel,scene,biz_type,biz_id,biz_date,title)
    VALUES(gen_random_uuid(),'test_a','u1','WECHAT_SUBSCRIBE','OVERDUE_ALERT','ACTION_ITEM',task,current_date,'重复');
    RAISE EXCEPTION 'duplicate notification accepted';
  EXCEPTION WHEN unique_violation THEN NULL;
  END;
  BEGIN
    INSERT INTO notification_logs(id,tenant_id,user_id,channel,scene,biz_type,biz_id,biz_date,title)
    VALUES(gen_random_uuid(),'test_a','u1','WECHAT_SUBSCRIBE','REVIEW_DAY','ACTION_ITEM',task,current_date,'非白名单');
    RAISE EXCEPTION 'unapproved scene accepted';
  EXCEPTION WHEN check_violation THEN NULL;
  END;
END $$;

DO $$
DECLARE
  store uuid := (SELECT id FROM stores WHERE tenant_id='test_a');
  auto_id uuid := gen_random_uuid();
  manual_id uuid := gen_random_uuid();
  card_id uuid := gen_random_uuid();
BEGIN
  BEGIN
    UPDATE tenant_rules SET tag_limit=21 WHERE tenant_id='test_a';
    RAISE EXCEPTION 'tag limit above 20 accepted';
  EXCEPTION WHEN check_violation THEN NULL;
  END;
  INSERT INTO inspection_sessions(id,tenant_id,client_msg_id,store_id,store_lifecycle_snapshot,
      submitted_by_user_id,supervisor_user_id,supervisor_name_snapshot,raw_text,
      submitted_inspect_mode,inspect_mode,ai_status)
  VALUES (auto_id,'test_a','auto',store,'REGULAR','u1','u1','甲','检查',NULL,NULL,'FAILED'),
         (manual_id,'test_a','manual',store,'REGULAR','u1','u1','甲','检查','REMOTE','REMOTE','PROCESSING');
  UPDATE inspection_sessions SET ai_status='PROCESSING',ai_retry_count=ai_retry_count+1
    WHERE id=auto_id AND tenant_id='test_a' AND ai_status='FAILED';
  ASSERT FOUND;
  UPDATE inspection_sessions SET ai_status='PROCESSING',ai_retry_count=ai_retry_count+1
    WHERE id=auto_id AND tenant_id='test_a' AND ai_status='FAILED';
  ASSERT NOT FOUND;
  UPDATE inspection_sessions SET inspect_mode='REMOTE',ai_status='PENDING_CONFIRM'
    WHERE id=auto_id AND ai_status='PROCESSING' AND ai_retry_count=1;
  ASSERT FOUND;
  UPDATE inspection_sessions SET supervisor_user_id='u2',supervisor_name_snapshot='乙' WHERE id=auto_id;
  -- 交接后原提交人的迟到确认必须无法命中当前负责人。
  UPDATE inspection_sessions SET ai_status='CONFIRMED',confirmed_at=now()
    WHERE tenant_id='test_a' AND id=auto_id AND supervisor_user_id='u1'
      AND ai_status='PENDING_CONFIRM';
  ASSERT NOT FOUND;
  ASSERT (SELECT ai_status='PENDING_CONFIRM' FROM inspection_sessions WHERE id=auto_id);
  ASSERT (SELECT revision=3 FROM inspection_sessions WHERE id=auto_id);
  ASSERT (SELECT submitted_inspect_mode IS NULL AND submitted_by_user_id='u1'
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
  INSERT INTO notification_logs(id,tenant_id,user_id,channel,scene,biz_type,biz_id,biz_date,title)
  VALUES(gen_random_uuid(),'test_a','u1','IN_APP','HANDOVER_ASSIGNED','MEMO_CARD',card_id,current_date,'交接');
  BEGIN
    INSERT INTO notification_logs(id,tenant_id,user_id,channel,scene,biz_type,biz_id,biz_date,title)
    VALUES(gen_random_uuid(),'test_a','u1','WECHAT_SUBSCRIBE','HANDOVER_ASSIGNED','MEMO_CARD',card_id,current_date,'交接');
    RAISE EXCEPTION 'handover sent outside app';
  EXCEPTION WHEN check_violation THEN NULL;
  END;
END $$;

DO $$
DECLARE
  store uuid := (SELECT id FROM stores WHERE tenant_id='test_a');
  memo uuid := gen_random_uuid();
BEGIN
  INSERT INTO voice_memos(id,tenant_id,client_msg_id,store_id,store_lifecycle_snapshot,
    creator_user_id,creator_name_snapshot,content_text,image_urls)
    VALUES(memo,'test_a','memo',store,'REGULAR','u1','甲','原文','["a"]');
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
    creator_user_id,creator_name_snapshot,content_text,ai_batch_started_at)
    VALUES(gen_random_uuid(),'test_a','expired',store,'REGULAR','u1','甲','排队',now()-interval '180 seconds');
  BEGIN
    UPDATE voice_memos SET ai_execution_started_at=clock_timestamp(),ai_attempt_count=1
      WHERE client_msg_id='expired';
    RAISE EXCEPTION 'expired job claimed';
  EXCEPTION WHEN check_violation THEN NULL;
  END;
  INSERT INTO inspection_sessions(id,tenant_id,client_msg_id,store_id,store_lifecycle_snapshot,
    submitted_by_user_id,supervisor_user_id,supervisor_name_snapshot,raw_text,
    ai_batch_started_at,ai_execution_started_at,ai_attempt_count)
    VALUES(gen_random_uuid(),'test_a','late',store,'REGULAR','u1','u1','甲','检查',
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
    WHERE tenant_id = 'test_a' AND NOT is_default_other ORDER BY id LIMIT 1;
  INSERT INTO biz_tag_relations(tenant_id,biz_type,biz_id,tag_item_id)
    VALUES ('test_a','MEMO_CARD',card,label.id);
  UPDATE tag_items SET name = '改名验证', status = 'DISABLED'
    WHERE tenant_id = 'test_a' AND id = label.id;
  ASSERT (SELECT tag_name_snapshot = label.name FROM biz_tag_relations
          WHERE tenant_id = 'test_a' AND biz_id = card);
  INSERT INTO biz_tag_relations(tenant_id,biz_type,biz_id,tag_item_id,tag_name_snapshot)
    SELECT tenant_id,'ACTION_ITEM',task,tag_item_id,tag_name_snapshot FROM biz_tag_relations
    WHERE tenant_id = 'test_a' AND biz_id = card;
  ASSERT (SELECT tag_name_snapshot = label.name FROM biz_tag_relations
          WHERE tenant_id = 'test_a' AND biz_id = task);
  BEGIN
    UPDATE biz_tag_relations SET tag_name_snapshot = NULL WHERE biz_id = card;
    RAISE EXCEPTION 'snapshot overwritten';
  EXCEPTION WHEN check_violation THEN NULL;
  END;
  BEGIN
    INSERT INTO biz_tag_relations(tenant_id,biz_type,biz_id,tag_item_id)
      VALUES ('test_b','INSPECTION_CARD',card,label.id);
    RAISE EXCEPTION 'cross-tenant snapshot accepted';
  EXCEPTION WHEN foreign_key_violation THEN NULL;
  END;
END $$;
ROLLBACK;

-- 同一人重复提交同一个创建请求仅一条，内容相同的新请求可独立创建。
BEGIN;
DO $$
DECLARE
  task action_items%ROWTYPE;
  msg uuid := gen_random_uuid();
  other_store uuid := gen_random_uuid();
  other_region uuid := gen_random_uuid();
BEGIN
  INSERT INTO action_items(id,tenant_id,store_id,category_id,source_type,action_type,
    risk_level,title,description,creator_user_id,creator_name_snapshot,assignee_user_id,
    assignee_name_snapshot,reviewer_user_id,reviewer_name_snapshot,deadline_at,original_deadline_at,
    client_msg_id,create_payload_hash)
    VALUES(gen_random_uuid(),'test_a',(SELECT id FROM stores WHERE tenant_id='test_a' LIMIT 1),
      (SELECT id FROM tag_categories WHERE tenant_id='test_a' AND workstream='B' LIMIT 1),
      'MANUAL','ACTION_PLAN','NEUTRAL','套餐推广','第二轮','reviewer','乙','manager','甲',
      'reviewer','乙',now(),now(),msg,repeat('a',64))
    RETURNING * INTO task;
  UPDATE action_items SET deadline_at = now()+interval '1 day', defer_count=1,
    assignee_user_id='another', assignee_name_snapshot='丙' WHERE id=task.id;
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
    UPDATE action_items SET creator_user_id='other' WHERE id=task.id;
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
  task.creator_user_id := 'another';
  INSERT INTO action_items SELECT task.*;
  BEGIN
    task.id := gen_random_uuid();
    task.client_msg_id := gen_random_uuid();
    task.create_payload_hash := NULL;
    INSERT INTO action_items SELECT task.*;
    RAISE EXCEPTION 'incomplete receipt accepted';
  EXCEPTION WHEN check_violation THEN NULL;
  END;
  INSERT INTO regions(id,tenant_id,path,name) VALUES(other_region,'test_b','/b/','B');
  INSERT INTO stores(id,tenant_id,region_id,store_code,name,lifecycle_stage)
    VALUES(other_store,'test_b',other_region,'002','B','REGULAR');
  task.id := gen_random_uuid();
  task.tenant_id := 'test_b';
  task.store_id := other_store;
  task.category_id := (SELECT id FROM tag_categories WHERE tenant_id='test_b' AND workstream='B' LIMIT 1);
  task.creator_user_id := 'reviewer';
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
  store uuid := (SELECT id FROM stores WHERE tenant_id='test_a' LIMIT 1);
  category uuid := (SELECT id FROM tag_categories WHERE tenant_id='test_a' AND workstream='A' AND code='COMPLAINT');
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
    creator_user_id,creator_name_snapshot,content_text,ai_status)
    VALUES(memo,'test_a','sop-memo',store,'REGULAR','u1','甲','出餐慢','MANUAL');
  INSERT INTO memo_cards(id,tenant_id,category_id,risk_level,summary,memo_id,routing_target,is_manual_classified)
    VALUES(card,'test_a',category,'NORMAL_ISSUE','出餐慢',memo,'STORE_ACTION',true);
  INSERT INTO action_items(id,tenant_id,store_id,category_id,source_type,action_type,risk_level,
    title,description,creator_user_id,creator_name_snapshot,assignee_user_id,assignee_name_snapshot,
    reviewer_user_id,reviewer_name_snapshot,sop_snapshot)
    VALUES(gen_random_uuid(),'test_a',store,category,'MANUAL','SOP_SUGGESTION','NEUTRAL',
      '出餐','出餐流程','u2','乙','u2','乙','u2','乙',snapshot)
    RETURNING * INTO sop;
  UPDATE memo_cards SET promoted_sop_id=sop.id WHERE id=card;
  INSERT INTO action_items(id,tenant_id,store_id,category_id,source_type,source_id,action_type,risk_level,
    title,description,creator_user_id,creator_name_snapshot,assignee_user_id,assignee_name_snapshot,
    reviewer_user_id,reviewer_name_snapshot)
    VALUES(fix,'test_a',store,category,'MEMO',card,'COMPLIANCE_FIX','NORMAL_ISSUE',
      '整改','整改','u2','乙','u1','甲','u2','乙');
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
