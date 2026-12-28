-- Isolated v1 database only. Run after the historical seed/fixture and before catalog_v2.
\set ON_ERROR_STOP on
INSERT INTO role_definitions(tenant_id,kind,name,status)
SELECT tenant_id,'CUSTOM','WX-03 自定义','ACTIVE' FROM tenant_authz WHERE seed_version=1;
INSERT INTO role_permissions(tenant_id,role_id,permission_code)
SELECT r.tenant_id,r.id,p.code FROM role_definitions r JOIN permission_definitions p USING (tenant_id)
WHERE r.name='WX-03 自定义' AND (p.code LIKE 'wechat.%' OR p.code='action.read');
INSERT INTO delegated_permissions(tenant_id,source_role_id,permission_code)
SELECT p.tenant_id,p.role_id,p.permission_code FROM role_permissions p
JOIN role_definitions r ON r.id=p.role_id AND r.tenant_id=p.tenant_id WHERE r.name='WX-03 自定义';
CREATE TEMP TABLE old_versions AS SELECT tenant_id,version FROM tenant_authz WHERE seed_version=1;
CREATE TEMP TABLE retained AS
 SELECT to_jsonb(p) AS row FROM role_permissions p WHERE permission_code NOT LIKE 'wechat.%'
 UNION ALL SELECT to_jsonb(d) FROM delegated_permissions d WHERE permission_code NOT LIKE 'wechat.%'
 UNION ALL SELECT to_jsonb(r) FROM role_definitions r
 UNION ALL SELECT to_jsonb(a) FROM system_audit_logs a
 UNION ALL SELECT to_jsonb(i) FROM action_items i
 UNION ALL SELECT to_jsonb(g) FROM member_grants g;
\ir migrations/202612280002_catalog_v2/migration.sql
DO $$
BEGIN
  ASSERT EXISTS (SELECT FROM old_versions);
  ASSERT NOT EXISTS (SELECT FROM old_versions v LEFT JOIN tenant_authz t USING (tenant_id)
    WHERE t.seed_version IS DISTINCT FROM 2 OR t.version IS DISTINCT FROM v.version+1);
  ASSERT NOT EXISTS (SELECT FROM permission_definitions WHERE code LIKE 'wechat.%');
  ASSERT NOT EXISTS (SELECT FROM role_permissions WHERE permission_code LIKE 'wechat.%');
  ASSERT NOT EXISTS (SELECT FROM delegated_permissions WHERE permission_code LIKE 'wechat.%');
  ASSERT NOT EXISTS (WITH actual AS (
    SELECT to_jsonb(p) FROM role_permissions p
    UNION ALL SELECT to_jsonb(d) FROM delegated_permissions d
    UNION ALL SELECT to_jsonb(r) FROM role_definitions r
    UNION ALL SELECT to_jsonb(a) FROM system_audit_logs a
    UNION ALL SELECT to_jsonb(i) FROM action_items i
    UNION ALL SELECT to_jsonb(g) FROM member_grants g)
    (TABLE retained EXCEPT ALL TABLE actual) UNION ALL (TABLE actual EXCEPT ALL TABLE retained));
END $$;
