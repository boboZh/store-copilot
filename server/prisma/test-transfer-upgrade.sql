-- Disposable v2 database with the v2 contract fixture only. Applies catalog_v3.
\set ON_ERROR_STOP on
CREATE TEMP TABLE before_upgrade AS SELECT * FROM tenant_authz WHERE seed_version=2;
INSERT INTO role_definitions(tenant_id,kind,name,status)
  SELECT tenant_id,'CUSTOM',label,'ACTIVE' FROM before_upgrade
    CROSS JOIN (VALUES ('仅旧'), ('仅新'), ('两者'), ('皆无')) cases(label);
INSERT INTO role_permissions(tenant_id,role_id,permission_code)
  SELECT tenant_id,id,code FROM role_definitions
    CROSS JOIN (VALUES ('action.read'),('action.transfer'),('action.received.transfer')) p(code)
  WHERE name IN ('仅旧','仅新','两者','皆无') AND (code='action.read'
    OR (code='action.transfer' AND name IN ('仅新','两者'))
    OR (code='action.received.transfer' AND name IN ('仅旧','两者')));
INSERT INTO delegated_permissions(tenant_id,source_role_id,permission_code)
  SELECT p.tenant_id,p.role_id,p.permission_code FROM role_permissions p
  JOIN role_definitions r ON (r.tenant_id,r.id)=(p.tenant_id,p.role_id)
  WHERE r.name IN ('仅旧','仅新','两者','皆无');
INSERT INTO role_sessions(tenant_id,client_id,session_ref,membership_id,role_id,grant_id,authz_version,expires_at)
  SELECT g.tenant_id,'cli_00000000000040008000000000000001',repeat('a',64),g.membership_id,
    g.role_id,g.id,b.version,now()+interval '1 day' FROM member_grants g
    JOIN before_upgrade b USING (tenant_id) LIMIT 1;
INSERT INTO action_item_logs(id,tenant_id,action_item_id,log_type,operator_membership_id,
  operator_account_id,operator_name_snapshot,content_text,meta)
  SELECT gen_random_uuid(),tenant_id,id,'TRANSFER',reviewer_membership_id,reviewer_account_id,
    reviewer_name_snapshot,'历史交接','{"kind":"REVIEWER"}' FROM action_items LIMIT 1;
INSERT INTO system_audit_logs(id,tenant_id,action,resource_type,metadata)
  SELECT gen_random_uuid(),tenant_id,'UPDATE','ROLE','{"permission":"action.received.transfer"}' FROM before_upgrade;
CREATE TEMP VIEW retained AS
  SELECT to_jsonb(p) AS value FROM role_permissions p
    JOIN role_definitions r ON (r.tenant_id,r.id)=(p.tenant_id,p.role_id)
    WHERE r.kind='CUSTOM' AND p.permission_code<>'action.received.transfer'
  UNION ALL SELECT to_jsonb(d) FROM delegated_permissions d WHERE permission_code<>'action.received.transfer'
  UNION ALL SELECT to_jsonb(a) FROM system_audit_logs a
  UNION ALL SELECT to_jsonb(l) FROM action_item_logs l
  UNION ALL SELECT to_jsonb(i) FROM action_items i
  UNION ALL SELECT to_jsonb(s) FROM role_sessions s;
CREATE TEMP TABLE original AS TABLE retained;
\ir migrations/202612280004_catalog_v3/migration.sql
DO $$
BEGIN
  ASSERT EXISTS (SELECT FROM before_upgrade);
  ASSERT NOT EXISTS (SELECT FROM before_upgrade b LEFT JOIN tenant_authz a USING (tenant_id)
    WHERE a.seed_version IS DISTINCT FROM 3 OR a.version IS DISTINCT FROM b.version+1);
  ASSERT EXISTS (SELECT FROM role_sessions s JOIN tenant_authz a USING (tenant_id)
    WHERE s.authz_version<>a.version);
  ASSERT EXISTS (SELECT FROM action_item_logs WHERE meta->>'kind'='REVIEWER');
  ASSERT NOT EXISTS (SELECT FROM permission_definitions WHERE code='action.received.transfer');
  ASSERT NOT EXISTS (SELECT FROM role_permissions WHERE permission_code='action.received.transfer');
  ASSERT NOT EXISTS (SELECT FROM delegated_permissions WHERE permission_code='action.received.transfer');
  ASSERT NOT EXISTS ((TABLE retained EXCEPT ALL TABLE original) UNION ALL
    (TABLE original EXCEPT ALL TABLE retained));
END $$;
