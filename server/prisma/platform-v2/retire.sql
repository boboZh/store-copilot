-- 只在新建 V2 隔离库、同步目录及首次登录前执行。旧环境不运行此文件。
BEGIN;
SET LOCAL search_path = public, pg_catalog;
LOCK TABLE tenant_authz, org_replica_versions, work_store_locks, role_sessions,
  regions, permission_definitions, role_definitions, role_permissions, member_grants,
  grant_scopes, delegated_roles, delegated_permissions IN ACCESS EXCLUSIVE MODE;
DO $$ BEGIN
  IF current_database() !~ '^store_v2_[a-z0-9_]+$'
    OR EXISTS (SELECT FROM tenant_authz) OR EXISTS (SELECT FROM org_replica_versions)
    OR EXISTS (SELECT FROM org_nodes) OR EXISTS (SELECT FROM regions)
    OR EXISTS (SELECT FROM role_sessions) OR EXISTS (SELECT FROM member_grants)
    OR EXISTS (SELECT FROM role_definitions) OR EXISTS (SELECT FROM permission_definitions) THEN
    RAISE EXCEPTION 'Refusing to retire local RBAC outside a fresh V2 database';
  END IF;
END $$;

-- 保留业务事务用于串行化的租户控制行，不再允许调用本地授权种子。
DROP FUNCTION seed_builtin_v3(text), verify_builtin_v3(text), builtin_roles_v3(), builtin_matrix_v3();
DROP TABLE delegated_permissions, delegated_roles, grant_scopes, member_grants,
  role_permissions, permission_definitions, role_definitions, regions RESTRICT;
DROP FUNCTION check_identity_edge();
CREATE OR REPLACE FUNCTION protect_catalog() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='INSERT' AND NEW.seed_version=0 THEN RETURN NEW; END IF;
  IF TG_OP='UPDATE' AND NEW.tenant_id=OLD.tenant_id AND NEW.version>=OLD.version
     AND NEW.seed_version=0 THEN RETURN NEW; END IF;
  RAISE EXCEPTION 'Protected tenant control' USING ERRCODE='23514';
END $$;
COMMIT;
