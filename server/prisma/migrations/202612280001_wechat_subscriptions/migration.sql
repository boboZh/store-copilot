BEGIN;
-- AlterTable
ALTER TABLE "notification_logs" ADD COLUMN     "app_id" TEXT,
ADD COLUMN     "attempt_id" UUID,
ADD COLUMN     "attempt_sequence" BIGINT,
ADD COLUMN     "binding_id" UUID,
ADD COLUMN     "client_id" TEXT,
ADD COLUMN     "delivery_source" TEXT,
ADD COLUMN     "next_attempt_at" TIMESTAMPTZ(3),
ADD COLUMN     "preference_sequence" BIGINT,
ADD COLUMN     "template_id" TEXT,
ADD COLUMN     "template_version" TEXT,
ADD COLUMN     "token_retries" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "transient_retries" INTEGER NOT NULL DEFAULT 0;

-- CreateTable
CREATE TABLE "wechat_subscription_receipts" (
    "id" UUID NOT NULL,
    "tenant_id" VARCHAR(64) NOT NULL,
    "membership_id" UUID NOT NULL,
    "client_id" TEXT NOT NULL,
    "app_id" TEXT NOT NULL,
    "request_id" UUID NOT NULL,
    "sequence" BIGINT NOT NULL,
    "session_ref" CHAR(64),
    "context_version" BIGINT NOT NULL,
    "subject_hash" CHAR(64) NOT NULL,
    "store_id" UUID NOT NULL,
    "entry" TEXT NOT NULL,
    "resource_id" UUID,
    "resource_hash" CHAR(64) NOT NULL,
    "scene" "Scene" NOT NULL,
    "template_id" TEXT NOT NULL,
    "expires_at" TIMESTAMPTZ(3) NOT NULL,
    "result_hash" CHAR(64),
    "status" TEXT NOT NULL DEFAULT 'PREPARED',
    "next_check_at" TIMESTAMPTZ(3),
    "check_count" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "wechat_subscription_receipts_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "wechat_subscription_preferences" (
    "tenant_id" VARCHAR(64) NOT NULL,
    "membership_id" UUID NOT NULL,
    "client_id" TEXT NOT NULL,
    "app_id" TEXT NOT NULL,
    "scene" "Scene" NOT NULL,
    "template_id" TEXT NOT NULL,
    "sequence" BIGINT NOT NULL,
    "binding_id" UUID,
    "status" TEXT NOT NULL,

    CONSTRAINT "wechat_subscription_preferences_pkey" PRIMARY KEY ("tenant_id","membership_id","client_id","app_id","scene","template_id")
);

-- CreateIndex
CREATE INDEX "subscription_checks" ON "wechat_subscription_receipts"("tenant_id", "status", "next_check_at", "id");

-- CreateIndex
CREATE INDEX "subscription_expiry" ON "wechat_subscription_receipts"("tenant_id", "expires_at", "id");

-- CreateIndex
CREATE UNIQUE INDEX "subscription_request_template" ON "wechat_subscription_receipts"("tenant_id", "membership_id", "request_id", "template_id");

-- CreateIndex
CREATE UNIQUE INDEX "notification_logs_attempt_id_key" ON "notification_logs"("attempt_id");

-- CreateIndex
CREATE INDEX "notification_due" ON "notification_logs"("tenant_id", "channel", "send_status", "next_attempt_at", "id");

-- AddForeignKey
ALTER TABLE "wechat_subscription_receipts" ADD CONSTRAINT "wechat_subscription_receipts_tenant_id_membership_id_fkey" FOREIGN KEY ("tenant_id", "membership_id") REFERENCES "business_profiles"("tenant_id", "membership_id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "wechat_subscription_receipts" ADD CONSTRAINT "wechat_subscription_receipts_tenant_id_store_id_fkey" FOREIGN KEY ("tenant_id", "store_id") REFERENCES "stores"("tenant_id", "id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "wechat_subscription_preferences" ADD CONSTRAINT "wechat_subscription_preferences_tenant_id_membership_id_fkey" FOREIGN KEY ("tenant_id", "membership_id") REFERENCES "business_profiles"("tenant_id", "membership_id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- WX-03 subscription constraints
CREATE SEQUENCE public.wechat_request_sequence;
GRANT USAGE ON SEQUENCE public.wechat_request_sequence TO rbac_runtime;

ALTER TABLE wechat_subscription_receipts
  ADD CHECK (scene IN ('FOOD_SAFETY_DISPATCH','VERIFY_PENDING','OVERDUE_ALERT')),
  ADD CHECK (client_id <> '' AND app_id <> '' AND template_id <> ''),
  ADD CHECK (sequence > 0 AND context_version >= 0 AND check_count >= 0),
  ADD CHECK (session_ref ~ '^[0-9a-f]{64}$' AND subject_hash ~ '^[0-9a-f]{64}$'
    AND resource_hash ~ '^[0-9a-f]{64}$' AND result_hash ~ '^[0-9a-f]{64}$'),
  ADD CHECK ((entry = 'MEMO' AND resource_id IS NULL)
    OR (entry IN ('INSPECTION','RECTIFICATION') AND resource_id IS NOT NULL)),
  ADD CHECK (status IN ('PREPARED','PENDING','ALLOWED','DENIED','UNKNOWN','SUPERSEDED')),
  ADD CHECK ((status = 'PREPARED') = (result_hash IS NULL)),
  ADD CHECK ((status IN ('PREPARED','PENDING')) = (session_ref IS NOT NULL));

ALTER TABLE wechat_subscription_preferences
  ADD CHECK (scene IN ('FOOD_SAFETY_DISPATCH','VERIFY_PENDING','OVERDUE_ALERT')),
  ADD CHECK (client_id <> '' AND app_id <> '' AND template_id <> '' AND sequence > 0),
  ADD CHECK (status IN ('PENDING','ALLOWED','DENIED','UNKNOWN')),
  ADD CHECK (status <> 'ALLOWED' OR binding_id IS NOT NULL);

ALTER TABLE notification_logs
  ADD CHECK (transient_retries >= 0 AND token_retries BETWEEN 0 AND 1),
  ADD CHECK (delivery_source IS NULL OR (channel = 'WECHAT_SUBSCRIBE'
    AND delivery_source IN ('REAL','SIMULATION','DISABLED'))),
  ADD CHECK (delivery_source IS DISTINCT FROM 'REAL' OR
    (client_id IS NOT NULL AND app_id IS NOT NULL AND template_id IS NOT NULL
      AND template_version IS NOT NULL AND preference_sequence IS NOT NULL AND preference_sequence > 0)),
  ADD CHECK (attempt_id IS NULL OR
    (delivery_source IS NOT DISTINCT FROM 'REAL' AND binding_id IS NOT NULL
      AND attempt_sequence IS NOT NULL AND attempt_sequence >= preference_sequence));
COMMIT;
