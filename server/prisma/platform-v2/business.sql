-- 仅适用于已安装 V2 的隔离库。保留原任职、账号与门店外键，角色及授权由 IAM 验证。
BEGIN;
DO $$ BEGIN
 IF current_database() !~ '^store_v2_[a-z0-9_]+$' OR to_regclass('public.org_replica_versions') IS NULL THEN
  RAISE EXCEPTION 'V2 isolated database required';
 END IF;
END $$;
DROP TRIGGER check_voice_memos ON voice_memos;
DROP TRIGGER check_inspection_sessions ON inspection_sessions;
ALTER TABLE voice_memos
 DROP CONSTRAINT voice_memos_tenant_id_ai_role_id_fkey,
 DROP CONSTRAINT voice_memos_tenant_id_ai_grant_id_fkey,
 DROP CONSTRAINT voice_memos_tenant_id_ai_operation_fkey,
 ADD CHECK (ai_operation IN ('memo.create','memo.ai.retry'));
ALTER TABLE inspection_sessions
 DROP CONSTRAINT inspection_sessions_tenant_id_ai_role_id_fkey,
 DROP CONSTRAINT inspection_sessions_tenant_id_ai_grant_id_fkey,
 DROP CONSTRAINT inspection_sessions_tenant_id_ai_operation_fkey,
 ADD CHECK (ai_operation IN ('inspection.create','inspection.ai.retry'));
ALTER TABLE system_audit_logs DROP CONSTRAINT system_audit_logs_tenant_id_role_id_fkey;
GRANT SELECT, INSERT, UPDATE ON tenant_rules,tag_categories,tag_items,tag_free_keywords,
 voice_memos,memo_cards,inspection_sessions,inspection_cards,action_items,notification_logs,
 wechat_subscription_receipts,wechat_subscription_preferences,store_defaults,departures TO rbac_runtime;
GRANT SELECT, INSERT ON action_item_logs TO rbac_runtime;
GRANT SELECT, INSERT, DELETE ON inspection_card_targets,biz_tag_relations TO rbac_runtime;
-- 复用原有未结任务的逐店串行规则，目录写入者不获得业务表权限。
CREATE TABLE work_store_locks (
 tenant_id varchar(64) NOT NULL, store_id uuid NOT NULL, revision bigint NOT NULL DEFAULT 0,
 PRIMARY KEY(tenant_id,store_id), FOREIGN KEY(tenant_id,store_id) REFERENCES stores(tenant_id,store_id)
);
CREATE FUNCTION create_work_store_lock() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
 INSERT INTO public.work_store_locks(tenant_id,store_id) VALUES(NEW.tenant_id,NEW.store_id);
 RETURN NEW;
END $$;
REVOKE EXECUTE ON FUNCTION create_work_store_lock() FROM PUBLIC;
CREATE TRIGGER create_work_store_lock AFTER INSERT ON stores FOR EACH ROW EXECUTE FUNCTION create_work_store_lock();
INSERT INTO work_store_locks(tenant_id,store_id) SELECT tenant_id,store_id FROM stores;
GRANT SELECT,UPDATE(revision) ON work_store_locks TO rbac_runtime;
GRANT UPDATE ON invitation_receipts TO rbac_runtime;
GRANT DELETE ON store_defaults,notification_logs,wechat_subscription_receipts TO rbac_runtime;
-- 仅初始化业务字典与阈值，取自原始 v3 基线，不创建授权。
CREATE FUNCTION init_business_defaults() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE t text := NEW.tenant_id;
BEGIN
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
  RETURN NEW;
END $$;
CREATE TRIGGER business_defaults AFTER INSERT ON tenant_authz FOR EACH ROW EXECUTE FUNCTION init_business_defaults();
REVOKE EXECUTE ON FUNCTION seed_builtin_v3(text) FROM rbac_runtime;
COMMIT;
