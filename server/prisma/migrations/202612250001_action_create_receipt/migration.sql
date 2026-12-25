BEGIN;
ALTER TABLE action_items
  ADD COLUMN client_msg_id UUID,
  ADD COLUMN create_payload_hash VARCHAR(64);
CREATE UNIQUE INDEX action_create_request
  ON action_items (tenant_id, creator_user_id, client_msg_id);

-- 历史单、巡查派单、记事转单等未使用独立创建接口的记录保留两个 NULL。
ALTER TABLE action_items ADD CONSTRAINT action_create_receipt CHECK (
  (client_msg_id IS NULL AND create_payload_hash IS NULL) OR
  (client_msg_id IS NOT NULL AND create_payload_hash IS NOT NULL
    AND create_payload_hash ~ '^[0-9a-f]{64}$'
    AND action_type = 'ACTION_PLAN' AND source_type = 'MANUAL' AND source_id IS NULL)
);
CREATE TRIGGER stable_action_create_receipt BEFORE UPDATE ON action_items FOR EACH ROW
  WHEN (OLD.client_msg_id IS DISTINCT FROM NEW.client_msg_id
    OR OLD.create_payload_hash IS DISTINCT FROM NEW.create_payload_hash
    OR (OLD.client_msg_id IS NOT NULL AND
      (OLD.tenant_id <> NEW.tenant_id OR OLD.creator_user_id <> NEW.creator_user_id)))
  EXECUTE FUNCTION preserve_fixed_fields();
COMMIT;
