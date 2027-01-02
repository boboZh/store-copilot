-- V2 空库专用。只在新建库的 Prisma 基线之后执行，禁止作为旧环境的升级脚本。
BEGIN;
SET LOCAL search_path = public, pg_catalog;
LOCK TABLE tenant_authz, stores, regions, role_sessions IN ACCESS EXCLUSIVE MODE;
DO $$
BEGIN
  IF current_database() !~ '^store_v2_[a-z0-9_]+$' OR
     EXISTS (SELECT FROM tenant_authz) OR EXISTS (SELECT FROM stores) OR
     EXISTS (SELECT FROM regions) OR EXISTS (SELECT FROM role_sessions) THEN
    RAISE EXCEPTION 'V2 requires a fresh isolated store_v2_* database';
  END IF;
  IF pg_has_role('rbac_runtime','store_directory_sync','MEMBER') OR
     pg_has_role('store_directory_sync','rbac_runtime','MEMBER') THEN
    RAISE EXCEPTION 'Directory and application roles must be isolated';
  END IF;
END $$;

CREATE TABLE org_replica_versions (
  tenant_id varchar(64) PRIMARY KEY CHECK (tenant_id=tenant_id::uuid::text),
  org_authz_version bigint NOT NULL CHECK (org_authz_version BETWEEN 1 AND 9007199254740991),
  org_directory_version bigint NOT NULL CHECK (org_directory_version BETWEEN 1 AND 9007199254740991)
);
CREATE TABLE org_nodes (
  tenant_id varchar(64) NOT NULL REFERENCES org_replica_versions,
  id uuid NOT NULL,
  parent_id uuid,
  kind text NOT NULL CHECK (kind IN ('HQ','REGION','AREA','DEPARTMENT','STORE')),
  name text NOT NULL CHECK (name ~ '\S'),
  status text NOT NULL CHECK (status IN ('ACTIVE','DISABLED','ARCHIVED')),
  effective_status text NOT NULL CHECK (effective_status IN ('ACTIVE','DISABLED','ARCHIVED')),
  directory_version bigint NOT NULL CHECK (directory_version BETWEEN 1 AND 9007199254740991),
  PRIMARY KEY (tenant_id,id),
  FOREIGN KEY (tenant_id,parent_id) REFERENCES org_nodes DEFERRABLE INITIALLY DEFERRED,
  CHECK ((parent_id IS NULL)=(kind='HQ') AND parent_id IS DISTINCT FROM id),
  CHECK (kind<>'HQ' OR status='ACTIVE')
);
CREATE UNIQUE INDEX one_hq ON org_nodes(tenant_id) WHERE kind='HQ';
CREATE INDEX org_children ON org_nodes(tenant_id,parent_id,id);

-- 保留业务表引用和 store_defaults。PostgreSQL 自动同步外键引用的列名。
ALTER TABLE stores RENAME COLUMN id TO store_id;
ALTER TABLE stores DROP CONSTRAINT stores_pkey, DROP COLUMN region_id, DROP COLUMN name,
  DROP COLUMN status, ADD PRIMARY KEY USING INDEX stores_tenant_id_id_key,
  ADD FOREIGN KEY (tenant_id,store_id) REFERENCES org_nodes(tenant_id,id),
  ADD COLUMN address text,
  ADD COLUMN planned_opening_date date,
  ADD COLUMN actual_opening_date date,
  ADD COLUMN normalized_code text GENERATED ALWAYS AS (lower(btrim(store_code))) STORED,
  ADD CHECK (btrim(store_code)<>''),
  ADD UNIQUE (tenant_id,normalized_code) DEFERRABLE INITIALLY DEFERRED;
-- 多次改码可能在同一批增量中交换编码，按最终值检查唯一性。
DROP INDEX stores_tenant_id_store_code_key;

DROP TRIGGER check_role_sessions ON role_sessions;
ALTER TABLE role_sessions
  DROP CONSTRAINT role_sessions_tenant_id_role_id_fkey,
  DROP CONSTRAINT role_sessions_tenant_id_grant_id_fkey,
  DROP COLUMN admin_version,
  ALTER COLUMN authz_version DROP DEFAULT,
  ADD COLUMN org_authz_version bigint NOT NULL CHECK (org_authz_version BETWEEN 1 AND 9007199254740991),
  ADD COLUMN view_kind text CHECK (view_kind IN ('TENANT','ORG','STORE')),
  ADD COLUMN node_id uuid,
  ADD COLUMN last_idempotency_key uuid,
  ADD COLUMN last_idempotency_digest text CHECK (last_idempotency_digest ~ '^[0-9a-f]{64}$'),
  ADD CHECK (authz_version BETWEEN 1 AND 9007199254740991 AND context_version>0),
  ADD CHECK ((role_id IS NULL)=(grant_id IS NULL)),
  ADD CHECK (view_kind IS NULL OR role_id IS NOT NULL),
  ADD CHECK ((node_id IS NOT NULL) = (coalesce(view_kind,'') IN ('ORG','STORE'))),
  ADD CHECK ((last_idempotency_key IS NULL)=(last_idempotency_digest IS NULL));

REVOKE ALL ON org_nodes,stores,org_replica_versions FROM PUBLIC,rbac_runtime;
GRANT SELECT ON org_nodes,stores,org_replica_versions TO rbac_runtime,store_directory_sync;
GRANT INSERT,UPDATE ON org_nodes,org_replica_versions TO store_directory_sync;
GRANT INSERT (tenant_id,store_id,store_code,address,lifecycle_stage,planned_opening_date,actual_opening_date),
      UPDATE (store_code,address,lifecycle_stage,planned_opening_date,actual_opening_date)
  ON stores TO store_directory_sync;
COMMIT;
