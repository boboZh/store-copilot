-- psql -v tenant_id=... -v ON_ERROR_STOP=1 -f seed.sql
BEGIN;
CREATE TEMP TABLE seed_context (
  tenant_id varchar(64) NOT NULL CHECK (tenant_id <> '' AND tenant_id = btrim(tenant_id))
) ON COMMIT DROP;
INSERT INTO seed_context VALUES (:'tenant_id');
INSERT INTO tenant_rules (id, tenant_id)
SELECT gen_random_uuid(), tenant_id FROM seed_context ON CONFLICT (tenant_id) DO NOTHING;

CREATE TEMP TABLE dictionary (
  stream "Stream", code text, name text, labels text[], PRIMARY KEY(stream, code)
) ON COMMIT DROP;
INSERT INTO dictionary VALUES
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
  ('B','OTHER','其他巡查事项',ARRAY['其他']);

INSERT INTO tag_categories (id,tenant_id,workstream,code,name)
SELECT gen_random_uuid(), tenant_id, stream, code, name
FROM dictionary CROSS JOIN seed_context
ON CONFLICT (tenant_id,workstream,code) DO NOTHING;

INSERT INTO tag_items (id,tenant_id,category_id,name,sort_order,is_default_other,counts_as_loss)
SELECT gen_random_uuid(), c.tenant_id, c.id, label, position_no, label = '其他',
       c.workstream = 'A' AND c.code = 'LOSS' AND label IN ('操作破损','过期/变质报损')
FROM dictionary d JOIN tag_categories c ON (c.workstream,c.code) = (d.stream,d.code)
JOIN seed_context t ON t.tenant_id = c.tenant_id
CROSS JOIN LATERAL unnest(d.labels) WITH ORDINALITY AS items(label,position_no)
ON CONFLICT (tenant_id,category_id,name) DO NOTHING;
COMMIT;
