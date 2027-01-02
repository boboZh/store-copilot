-- 保留同一会话在 24 小时内的所有回执，后一次切换不会覆盖前一键的结果。
CREATE TABLE context_receipts (
  tenant_id varchar(64) NOT NULL, client_id text NOT NULL, session_ref char(64) NOT NULL,
  idempotency_key uuid NOT NULL, digest text NOT NULL CHECK (digest ~ '^[0-9a-f]{64}$'),
  receipt jsonb NOT NULL, expires_at timestamptz NOT NULL DEFAULT (now()+interval '24 hours'),
  PRIMARY KEY (tenant_id,client_id,session_ref,idempotency_key),
  FOREIGN KEY (tenant_id,client_id,session_ref) REFERENCES role_sessions
);
CREATE INDEX context_receipts_expiry ON context_receipts(expires_at);
GRANT SELECT,INSERT,DELETE ON context_receipts TO rbac_runtime;
GRANT SELECT,INSERT,UPDATE ON business_profiles,tenant_authz,role_sessions TO rbac_runtime;
GRANT SELECT,INSERT ON invitation_receipts,system_audit_logs TO rbac_runtime;
