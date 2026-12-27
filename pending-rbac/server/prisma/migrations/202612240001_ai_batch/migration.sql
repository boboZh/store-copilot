BEGIN;
ALTER TABLE voice_memos
  ADD COLUMN ai_batch_started_at timestamptz(3),
  ADD COLUMN ai_execution_started_at timestamptz(3),
  ADD COLUMN ai_attempt_count integer NOT NULL DEFAULT 0;
-- No prior execution history. Use the last known update for retried batches.
UPDATE voice_memos SET ai_batch_started_at = CASE WHEN ai_retry_count = 0 THEN created_at ELSE updated_at END;
ALTER TABLE voice_memos ALTER COLUMN ai_batch_started_at SET NOT NULL,
  ALTER COLUMN ai_batch_started_at SET DEFAULT CURRENT_TIMESTAMP;
CREATE INDEX "voice_memos_tenant_id_ai_status_ai_batch_started_at_idx" ON voice_memos(tenant_id, ai_status, ai_batch_started_at);
CREATE INDEX "voice_memos_tenant_id_ai_status_ai_execution_started_at_idx" ON voice_memos(tenant_id, ai_status, ai_execution_started_at);
ALTER TABLE inspection_sessions
  ADD COLUMN ai_batch_started_at timestamptz(3),
  ADD COLUMN ai_execution_started_at timestamptz(3),
  ADD COLUMN ai_attempt_count integer NOT NULL DEFAULT 0;
-- No prior execution history. Use the last known update for retried batches.
UPDATE inspection_sessions SET ai_batch_started_at = CASE WHEN ai_retry_count = 0 THEN created_at ELSE updated_at END;
ALTER TABLE inspection_sessions ALTER COLUMN ai_batch_started_at SET NOT NULL,
  ALTER COLUMN ai_batch_started_at SET DEFAULT CURRENT_TIMESTAMP;
CREATE INDEX "inspection_sessions_tenant_id_ai_status_ai_batch_started_at_idx" ON inspection_sessions(tenant_id, ai_status, ai_batch_started_at);
CREATE INDEX "inspection_sessions_tenant_id_ai_status_ai_execution_starte_idx" ON inspection_sessions(tenant_id, ai_status, ai_execution_started_at);
ALTER TABLE voice_memos ADD CONSTRAINT valid_ai_attempt CHECK (
  ai_retry_count >= 0 AND ai_attempt_count BETWEEN 0 AND 2
  AND (ai_execution_started_at IS NULL) = (ai_attempt_count = 0)
  AND ai_execution_started_at >= ai_batch_started_at
);
ALTER TABLE inspection_sessions ADD CONSTRAINT valid_ai_attempt CHECK (
  ai_retry_count >= 0 AND ai_attempt_count BETWEEN 0 AND 2
  AND (ai_execution_started_at IS NULL) = (ai_attempt_count = 0)
  AND ai_execution_started_at >= ai_batch_started_at
);

CREATE FUNCTION guard_ai_batch() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.ai_retry_count <> OLD.ai_retry_count THEN
    IF OLD.ai_status::text <> 'FAILED' OR NEW.ai_status::text NOT IN ('PENDING','PROCESSING')
       OR NEW.ai_retry_count <> OLD.ai_retry_count + 1 THEN
      RAISE EXCEPTION 'Invalid AI retry' USING ERRCODE = '23514';
    END IF;
    NEW.ai_batch_started_at := clock_timestamp();
    NEW.updated_at := NEW.ai_batch_started_at;
    NEW.ai_execution_started_at := NULL;
    NEW.ai_attempt_count := 0;
    NEW.ai_error_msg := NULL;
  ELSIF OLD.ai_status::text = 'FAILED' AND NEW.ai_status::text IN ('PENDING','PROCESSING') THEN
    RAISE EXCEPTION 'Missing AI retry increment' USING ERRCODE = '23514';
  ELSIF NEW.ai_batch_started_at <> OLD.ai_batch_started_at
      OR (OLD.ai_execution_started_at IS NOT NULL AND
          NEW.ai_execution_started_at IS DISTINCT FROM OLD.ai_execution_started_at)
      OR NEW.ai_attempt_count NOT BETWEEN OLD.ai_attempt_count AND OLD.ai_attempt_count + 1 THEN
    RAISE EXCEPTION 'Invalid AI budget change' USING ERRCODE = '23514';
  END IF;
  IF OLD.ai_status::text IN ('PENDING','PROCESSING')
     AND (NEW.ai_attempt_count > OLD.ai_attempt_count OR NEW.ai_status::text IN ('SUCCESS','PENDING_CONFIRM'))
     AND (clock_timestamp() >= NEW.ai_batch_started_at + interval '180 seconds'
          OR clock_timestamp() >= NEW.ai_execution_started_at + interval '120 seconds') THEN
    RAISE EXCEPTION 'Expired AI batch' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER memo_ai_batch BEFORE UPDATE ON voice_memos
  FOR EACH ROW EXECUTE FUNCTION guard_ai_batch();
CREATE TRIGGER inspection_ai_batch BEFORE UPDATE ON inspection_sessions
  FOR EACH ROW EXECUTE FUNCTION guard_ai_batch();
COMMIT;
