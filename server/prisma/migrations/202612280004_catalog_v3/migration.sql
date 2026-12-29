-- Run as the migration owner. The exclusive locks also serialize tenant initialization.
BEGIN;
LOCK TABLE public.tenant_authz, public.role_definitions, public.permission_definitions,
  public.role_permissions, public.delegated_permissions IN ACCESS EXCLUSIVE MODE;
DO $$
DECLARE t text;
BEGIN
  IF EXISTS (SELECT FROM public.tenant_authz WHERE seed_version NOT IN (0,2)
      OR version < 0 OR version = 9223372036854775807)
    OR EXISTS (SELECT FROM public.tenant_authz a WHERE seed_version=0 AND (
      EXISTS (SELECT FROM public.permission_definitions WHERE tenant_id=a.tenant_id)
      OR EXISTS (SELECT FROM public.role_definitions WHERE tenant_id=a.tenant_id)))
  THEN RAISE EXCEPTION 'Unsupported tenant authorization version or partial seed'; END IF;
  FOR t IN SELECT tenant_id FROM public.tenant_authz WHERE seed_version=2 LOOP
    PERFORM public.verify_builtin_v2(t);
  END LOOP;
END $$;

ALTER TABLE public.role_permissions DISABLE TRIGGER protect_role_permissions;
ALTER TABLE public.permission_definitions DISABLE TRIGGER protect_permissions;
ALTER TABLE public.tenant_authz DISABLE TRIGGER protect_control;
DELETE FROM public.delegated_permissions WHERE permission_code='action.received.transfer';
DELETE FROM public.role_permissions WHERE permission_code='action.received.transfer';
DELETE FROM public.permission_definitions WHERE code='action.received.transfer';
INSERT INTO public.role_permissions(tenant_id,role_id,permission_code)
  SELECT tenant_id,id,'action.transfer' FROM public.role_definitions
  WHERE kind='PRESET' AND builtin_code='DIRECTOR';
UPDATE public.tenant_authz SET seed_version=3, version=version+1 WHERE seed_version=2;
ALTER TABLE public.tenant_authz ENABLE TRIGGER protect_control;
ALTER TABLE public.permission_definitions ENABLE TRIGGER protect_permissions;
ALTER TABLE public.role_permissions ENABLE TRIGGER protect_role_permissions;
DROP FUNCTION public.seed_builtin_v2(text), public.verify_builtin_v2(text),
  public.builtin_roles_v2(), public.builtin_matrix_v2();

-- BEGIN GENERATED CATALOG V3
CREATE OR REPLACE FUNCTION protect_catalog() RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER
SET search_path = pg_catalog AS $$
DECLARE
  protected boolean := true;
BEGIN
  IF TG_TABLE_NAME = 'tenant_authz' THEN
    IF TG_OP = 'INSERT' AND NEW.seed_version = 0 THEN RETURN NEW; END IF;
    IF TG_OP = 'UPDATE' AND NEW.tenant_id = OLD.tenant_id AND NEW.version >= OLD.version THEN
      IF NEW.seed_version = OLD.seed_version THEN RETURN NEW; END IF;
      IF current_user = 'store_seed_owner' AND OLD.seed_version = 0 AND NEW.seed_version = 3 THEN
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

CREATE FUNCTION public.builtin_matrix_v3()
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
    ('action.transfer', '转派执行职责', '转派与延期', ARRAY['WECHAT_MINI'], 'RESOURCE', true, ARRAY['SUPERVISOR','DIRECTOR']),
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
CREATE FUNCTION public.builtin_roles_v3()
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
CREATE FUNCTION public.verify_builtin_v3(t text) RETURNS boolean
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF EXISTS (
    WITH expected AS (SELECT code,name,module,clients,scope_kind,configurable FROM public.builtin_matrix_v3()),
    actual AS (SELECT code,name,module,clients,scope_kind,configurable FROM public.permission_definitions WHERE tenant_id=t)
    (TABLE expected EXCEPT TABLE actual) UNION ALL (TABLE actual EXCEPT TABLE expected)
  ) OR EXISTS (
    WITH expected AS (SELECT * FROM public.builtin_roles_v3()),
    actual AS (SELECT builtin_code,name,kind FROM public.role_definitions WHERE tenant_id=t AND kind<>'CUSTOM')
    (TABLE expected EXCEPT TABLE actual) UNION ALL (TABLE actual EXCEPT TABLE expected)
  ) OR EXISTS (
    WITH expected AS (SELECT code,unnest(granted_to) FROM public.builtin_matrix_v3()),
    actual AS (SELECT p.permission_code,r.builtin_code FROM public.role_permissions p
      JOIN public.role_definitions r ON r.tenant_id=p.tenant_id AND r.id=p.role_id
      WHERE p.tenant_id=t AND r.kind<>'CUSTOM')
    (TABLE expected EXCEPT TABLE actual) UNION ALL (TABLE actual EXCEPT TABLE expected)
  ) THEN
    RAISE EXCEPTION 'Invalid built-in definitions';
  END IF;
  RETURN true;
END $$;

CREATE FUNCTION public.seed_builtin_v3(t text) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  PERFORM 1 FROM public.tenant_authz WHERE tenant_id=t AND seed_version=0 FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Missing or already initialized tenant'; END IF;

  INSERT INTO public.permission_definitions(tenant_id,code,name,module,clients,scope_kind,configurable)
    SELECT t,code,name,module,clients,scope_kind,configurable FROM public.builtin_matrix_v3();
  INSERT INTO public.role_definitions(tenant_id,kind,builtin_code,name,status)
    SELECT t,kind,builtin_code,name,'ACTIVE' FROM public.builtin_roles_v3();
  INSERT INTO public.role_permissions(tenant_id,role_id,permission_code)
    SELECT t,r.id,m.code FROM public.builtin_matrix_v3() m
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
  PERFORM public.verify_builtin_v3(t);
  UPDATE public.tenant_authz SET seed_version=3 WHERE tenant_id=t;
  RETURN true;
END $$;

REVOKE ALL ON FUNCTION public.builtin_matrix_v3(),public.builtin_roles_v3(),
  public.verify_builtin_v3(text),public.seed_builtin_v3(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.builtin_matrix_v3(),public.builtin_roles_v3(),
  public.verify_builtin_v3(text) TO store_seed_owner,rbac_runtime;
ALTER FUNCTION public.seed_builtin_v3(text) OWNER TO store_seed_owner;
GRANT EXECUTE ON FUNCTION public.seed_builtin_v3(text) TO rbac_runtime;

SELECT public.verify_builtin_v3(tenant_id) FROM public.tenant_authz WHERE seed_version=3;
COMMIT;
