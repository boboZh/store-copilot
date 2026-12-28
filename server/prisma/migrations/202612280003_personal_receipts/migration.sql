BEGIN;
-- Original WX-03 was never released. Refuse to discard unexpected resource associations.
LOCK TABLE public.wechat_subscription_receipts IN ACCESS EXCLUSIVE MODE;
DO $$ BEGIN
  IF EXISTS (SELECT FROM public.wechat_subscription_receipts) THEN
    RAISE EXCEPTION 'Unexpected legacy subscription receipts';
  END IF;
END $$;
ALTER TABLE public.wechat_subscription_receipts
  DROP COLUMN store_id, DROP COLUMN entry, DROP COLUMN resource_id, DROP COLUMN resource_hash;
ALTER TABLE public.wechat_subscription_receipts RENAME CONSTRAINT wechat_subscription_receipts_check4 TO subscription_result_state;
ALTER TABLE public.wechat_subscription_receipts RENAME CONSTRAINT wechat_subscription_receipts_check5 TO subscription_session_state;
-- WX-03 personal receipt constraints
ALTER TABLE public.wechat_subscription_receipts ADD CONSTRAINT subscription_hashes
  CHECK (session_ref ~ '^[0-9a-f]{64}$' AND subject_hash ~ '^[0-9a-f]{64}$'
    AND result_hash ~ '^[0-9a-f]{64}$');

-- Historical, simulated and disabled events must never be promoted during retries.
CREATE TRIGGER immutable_notification_origin BEFORE UPDATE ON public.notification_logs
  FOR EACH ROW WHEN (OLD.delivery_source IS DISTINCT FROM NEW.delivery_source
    OR OLD.client_id IS DISTINCT FROM NEW.client_id OR OLD.app_id IS DISTINCT FROM NEW.app_id
    OR OLD.template_id IS DISTINCT FROM NEW.template_id OR OLD.template_version IS DISTINCT FROM NEW.template_version
    OR OLD.preference_sequence IS DISTINCT FROM NEW.preference_sequence
    OR (OLD.binding_id IS NOT NULL AND OLD.binding_id IS DISTINCT FROM NEW.binding_id))
  EXECUTE FUNCTION public.preserve_fixed_fields();
COMMIT;
