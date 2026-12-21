BEGIN;

-- CreateEnum
CREATE TYPE "Active" AS ENUM ('ACTIVE', 'DISABLED');

-- CreateEnum
CREATE TYPE "Role" AS ENUM ('PART_TIME', 'STAFF', 'MANAGER', 'SUPERVISOR', 'DIRECTOR');

-- CreateEnum
CREATE TYPE "Scope" AS ENUM ('REGION', 'STORE');

-- CreateEnum
CREATE TYPE "Stream" AS ENUM ('A', 'B');

-- CreateEnum
CREATE TYPE "TagStatus" AS ENUM ('ENABLED', 'DISABLED');

-- CreateEnum
CREATE TYPE "Biz" AS ENUM ('MEMO_CARD', 'INSPECTION_CARD', 'ACTION_ITEM');

-- CreateEnum
CREATE TYPE "KeywordStatus" AS ENUM ('PENDING', 'PROMOTED', 'IGNORED');

-- CreateEnum
CREATE TYPE "MemoStatus" AS ENUM ('PENDING', 'SUCCESS', 'FAILED', 'MANUAL');

-- CreateEnum
CREATE TYPE "Route" AS ENUM ('HANDOVER', 'STORE_ACTION', 'PRODUCT_POOL', 'PREP_ACTION', 'ARCHIVE');

-- CreateEnum
CREATE TYPE "InspectionStatus" AS ENUM ('PROCESSING', 'PENDING_CONFIRM', 'CONFIRMED', 'FAILED');

-- CreateEnum
CREATE TYPE "CardStatus" AS ENUM ('PENDING_CONFIRM', 'CONFIRMED', 'DISCARDED');

-- CreateEnum
CREATE TYPE "Source" AS ENUM ('MEMO', 'INSPECTION', 'MANUAL');

-- CreateEnum
CREATE TYPE "LogType" AS ENUM ('PROGRESS', 'SUBMIT_VERIFY', 'APPROVE', 'REJECT', 'DEFER', 'TRANSFER', 'CLOSE');

-- CreateEnum
CREATE TYPE "Channel" AS ENUM ('IN_APP', 'WECHAT_SUBSCRIBE');

-- CreateEnum
CREATE TYPE "Scene" AS ENUM ('FOOD_SAFETY_DISPATCH', 'VERIFY_PENDING', 'OVERDUE_ALERT', 'DUE_SOON', 'REVIEW_DAY', 'VERIFY_REJECTED', 'FOOD_SAFETY_COMPLAINT', 'LOSS_FREQ_ALERT', 'HANDOVER_ASSIGNED');

-- CreateEnum
CREATE TYPE "Delivery" AS ENUM ('PENDING', 'SENT', 'FAILED', 'SKIPPED');

-- CreateTable
CREATE TABLE "regions" (
    "id" UUID NOT NULL,
    "tenant_id" VARCHAR(64) NOT NULL,
    "parent_id" UUID,
    "path" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "sort_order" INTEGER NOT NULL DEFAULT 0,
    "status" "Active" NOT NULL DEFAULT 'ACTIVE',
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "regions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "stores" (
    "id" UUID NOT NULL,
    "tenant_id" VARCHAR(64) NOT NULL,
    "region_id" UUID NOT NULL,
    "store_code" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "lifecycle_stage" "StoreLifecycleStage" NOT NULL,
    "status" "Active" NOT NULL DEFAULT 'ACTIVE',
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "stores_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "user_store_roles" (
    "id" UUID NOT NULL,
    "tenant_id" VARCHAR(64) NOT NULL,
    "user_id" TEXT NOT NULL,
    "user_name_snapshot" TEXT NOT NULL,
    "store_id" UUID NOT NULL,
    "role_code" "Role" NOT NULL,
    "status" "Active" NOT NULL DEFAULT 'ACTIVE',
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "user_store_roles_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "supervisor_scopes" (
    "id" UUID NOT NULL,
    "tenant_id" VARCHAR(64) NOT NULL,
    "user_id" TEXT NOT NULL,
    "scope_type" "Scope" NOT NULL,
    "scope_id" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "supervisor_scopes_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "tag_categories" (
    "id" UUID NOT NULL,
    "tenant_id" VARCHAR(64) NOT NULL,
    "workstream" "Stream" NOT NULL,
    "code" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "is_system_fixed" BOOLEAN NOT NULL DEFAULT true,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "tag_categories_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "tag_items" (
    "id" UUID NOT NULL,
    "tenant_id" VARCHAR(64) NOT NULL,
    "category_id" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "prompt_hint" TEXT,
    "status" "TagStatus" NOT NULL DEFAULT 'ENABLED',
    "sort_order" INTEGER NOT NULL DEFAULT 0,
    "is_default_other" BOOLEAN NOT NULL DEFAULT false,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "tag_items_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "biz_tag_relations" (
    "tenant_id" VARCHAR(64) NOT NULL,
    "biz_type" "Biz" NOT NULL,
    "biz_id" UUID NOT NULL,
    "tag_item_id" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "biz_tag_relations_pkey" PRIMARY KEY ("tenant_id","biz_type","biz_id","tag_item_id")
);

-- CreateTable
CREATE TABLE "tag_free_keywords" (
    "id" UUID NOT NULL,
    "tenant_id" VARCHAR(64) NOT NULL,
    "category_id" UUID NOT NULL,
    "keyword" TEXT NOT NULL,
    "hit_count" INTEGER NOT NULL DEFAULT 1,
    "promoted_tag_id" UUID,
    "status" "KeywordStatus" NOT NULL DEFAULT 'PENDING',
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "tag_free_keywords_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "voice_memos" (
    "id" UUID NOT NULL,
    "tenant_id" VARCHAR(64) NOT NULL,
    "client_msg_id" TEXT NOT NULL,
    "store_id" UUID NOT NULL,
    "store_lifecycle_snapshot" "StoreLifecycleStage" NOT NULL,
    "image_urls" JSONB NOT NULL DEFAULT '[]',
    "ai_retry_count" INTEGER NOT NULL DEFAULT 0,
    "ai_error_msg" TEXT,
    "creator_user_id" TEXT NOT NULL,
    "creator_name_snapshot" TEXT NOT NULL,
    "handover_target_user_id" TEXT,
    "content_text" TEXT NOT NULL,
    "ai_status" "MemoStatus" NOT NULL DEFAULT 'PENDING',
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "voice_memos_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "memo_cards" (
    "id" UUID NOT NULL,
    "tenant_id" VARCHAR(64) NOT NULL,
    "category_id" UUID NOT NULL,
    "free_keywords" JSONB NOT NULL DEFAULT '[]',
    "risk_level" "RiskLevel" NOT NULL,
    "extracted_entities" JSONB NOT NULL DEFAULT '{}',
    "summary" TEXT NOT NULL,
    "action_item_id" UUID,
    "memo_id" UUID NOT NULL,
    "routing_target" "Route" NOT NULL,
    "is_manual_classified" BOOLEAN NOT NULL DEFAULT false,
    "handover_acked_at" TIMESTAMPTZ(3),
    "handover_acked_by" TEXT,
    "promoted_sop_id" UUID,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "memo_cards_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "inspection_sessions" (
    "revision" BIGINT NOT NULL DEFAULT 0,
    "id" UUID NOT NULL,
    "tenant_id" VARCHAR(64) NOT NULL,
    "client_msg_id" TEXT NOT NULL,
    "store_id" UUID NOT NULL,
    "store_lifecycle_snapshot" "StoreLifecycleStage" NOT NULL,
    "image_urls" JSONB NOT NULL DEFAULT '[]',
    "ai_retry_count" INTEGER NOT NULL DEFAULT 0,
    "ai_error_msg" TEXT,
    "supervisor_user_id" TEXT NOT NULL,
    "supervisor_name_snapshot" TEXT NOT NULL,
    "submitted_inspect_mode" "InspectMode",
    "submitted_by_user_id" TEXT NOT NULL,
    "inspect_mode" "InspectMode",
    "raw_text" TEXT NOT NULL,
    "ai_status" "InspectionStatus" NOT NULL DEFAULT 'PROCESSING',
    "confirmed_at" TIMESTAMPTZ(3),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "inspection_sessions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "inspection_cards" (
    "id" UUID NOT NULL,
    "tenant_id" VARCHAR(64) NOT NULL,
    "category_id" UUID NOT NULL,
    "free_keywords" JSONB NOT NULL DEFAULT '[]',
    "risk_level" "RiskLevel" NOT NULL,
    "extracted_entities" JSONB NOT NULL DEFAULT '{}',
    "summary" TEXT NOT NULL,
    "action_item_id" UUID,
    "session_id" UUID NOT NULL,
    "generate_action" BOOLEAN NOT NULL DEFAULT false,
    "suggested_action_type" "ActionItemType",
    "assignee_user_id" TEXT,
    "assignee_name_snapshot" TEXT,
    "deadline_at" TIMESTAMPTZ(3),
    "evidence_image_urls" JSONB NOT NULL DEFAULT '[]',
    "card_status" "CardStatus" NOT NULL DEFAULT 'PENDING_CONFIRM',
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "inspection_cards_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "inspection_card_targets" (
    "id" UUID NOT NULL,
    "tenant_id" VARCHAR(64) NOT NULL,
    "card_id" UUID NOT NULL,
    "user_id" TEXT NOT NULL,
    "user_name_snapshot" TEXT NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "inspection_card_targets_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "action_items" (
    "revision" BIGINT NOT NULL DEFAULT 0,
    "id" UUID NOT NULL,
    "tenant_id" VARCHAR(64) NOT NULL,
    "store_id" UUID NOT NULL,
    "source_type" "Source" NOT NULL,
    "source_id" UUID,
    "category_id" UUID NOT NULL,
    "free_keywords" JSONB NOT NULL DEFAULT '[]',
    "action_type" "ActionItemType" NOT NULL,
    "status" "ActionItemStatus" NOT NULL DEFAULT 'TODO',
    "risk_level" "RiskLevel" NOT NULL,
    "title" TEXT NOT NULL,
    "description" TEXT NOT NULL,
    "evidence_image_urls" JSONB NOT NULL DEFAULT '[]',
    "creator_user_id" TEXT NOT NULL,
    "creator_name_snapshot" TEXT NOT NULL,
    "assignee_user_id" TEXT NOT NULL,
    "assignee_name_snapshot" TEXT NOT NULL,
    "reviewer_user_id" TEXT NOT NULL,
    "reviewer_name_snapshot" TEXT NOT NULL,
    "original_deadline_at" TIMESTAMPTZ(3),
    "deadline_at" TIMESTAMPTZ(3),
    "defer_count" INTEGER NOT NULL DEFAULT 0,
    "completed_at" TIMESTAMPTZ(3),
    "close_reason" TEXT,
    "promoted_sop_id" UUID,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "action_items_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "action_item_logs" (
    "id" UUID NOT NULL,
    "tenant_id" VARCHAR(64) NOT NULL,
    "action_item_id" UUID NOT NULL,
    "log_type" "LogType" NOT NULL,
    "operator_user_id" TEXT NOT NULL,
    "operator_name_snapshot" TEXT NOT NULL,
    "content_text" TEXT NOT NULL,
    "image_urls" JSONB NOT NULL DEFAULT '[]',
    "meta" JSONB NOT NULL DEFAULT '{}',
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "action_item_logs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "notification_logs" (
    "id" UUID NOT NULL,
    "tenant_id" VARCHAR(64) NOT NULL,
    "user_id" TEXT NOT NULL,
    "channel" "Channel" NOT NULL,
    "scene" "Scene" NOT NULL,
    "biz_type" "Biz" NOT NULL,
    "biz_id" UUID NOT NULL,
    "biz_date" DATE NOT NULL,
    "title" TEXT NOT NULL,
    "is_read" BOOLEAN NOT NULL DEFAULT false,
    "send_status" "Delivery" NOT NULL DEFAULT 'PENDING',
    "error_msg" TEXT,
    "sent_at" TIMESTAMPTZ(3),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "notification_logs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "tenant_rules" (
    "id" UUID NOT NULL,
    "tenant_id" VARCHAR(64) NOT NULL,
    "loss_days" INTEGER NOT NULL DEFAULT 7,
    "loss_count" INTEGER NOT NULL DEFAULT 5,
    "sop_days" INTEGER NOT NULL DEFAULT 30,
    "sop_stores" INTEGER NOT NULL DEFAULT 2,
    "sop_count" INTEGER NOT NULL DEFAULT 3,
    "tag_limit" INTEGER NOT NULL DEFAULT 20,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "tenant_rules_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "regions_tenant_id_parent_id_sort_order_idx" ON "regions"("tenant_id", "parent_id", "sort_order");

-- CreateIndex
CREATE INDEX "regions_tenant_id_path_idx" ON "regions"("tenant_id", "path" text_pattern_ops);

-- CreateIndex
CREATE UNIQUE INDEX "regions_tenant_id_id_key" ON "regions"("tenant_id", "id");

-- CreateIndex
CREATE INDEX "stores_tenant_id_region_id_status_idx" ON "stores"("tenant_id", "region_id", "status");

-- CreateIndex
CREATE UNIQUE INDEX "stores_tenant_id_id_key" ON "stores"("tenant_id", "id");

-- CreateIndex
CREATE UNIQUE INDEX "stores_tenant_id_store_code_key" ON "stores"("tenant_id", "store_code");

-- CreateIndex
CREATE INDEX "user_store_roles_tenant_id_store_id_status_idx" ON "user_store_roles"("tenant_id", "store_id", "status");

-- CreateIndex
CREATE UNIQUE INDEX "user_store_roles_tenant_id_id_key" ON "user_store_roles"("tenant_id", "id");

-- CreateIndex
CREATE UNIQUE INDEX "user_store_roles_tenant_id_user_id_store_id_role_code_key" ON "user_store_roles"("tenant_id", "user_id", "store_id", "role_code");

-- CreateIndex
CREATE UNIQUE INDEX "supervisor_scopes_tenant_id_id_key" ON "supervisor_scopes"("tenant_id", "id");

-- CreateIndex
CREATE UNIQUE INDEX "supervisor_scopes_tenant_id_user_id_scope_type_scope_id_key" ON "supervisor_scopes"("tenant_id", "user_id", "scope_type", "scope_id");

-- CreateIndex
CREATE UNIQUE INDEX "tag_categories_tenant_id_id_key" ON "tag_categories"("tenant_id", "id");

-- CreateIndex
CREATE UNIQUE INDEX "tag_categories_tenant_id_workstream_code_key" ON "tag_categories"("tenant_id", "workstream", "code");

-- CreateIndex
CREATE INDEX "tag_items_tenant_id_category_id_status_sort_order_idx" ON "tag_items"("tenant_id", "category_id", "status", "sort_order");

-- CreateIndex
CREATE UNIQUE INDEX "tag_items_tenant_id_id_key" ON "tag_items"("tenant_id", "id");

-- CreateIndex
CREATE UNIQUE INDEX "tag_items_tenant_id_category_id_name_key" ON "tag_items"("tenant_id", "category_id", "name");

-- CreateIndex
CREATE UNIQUE INDEX "tag_items_tenant_id_category_id_id_key" ON "tag_items"("tenant_id", "category_id", "id");

-- CreateIndex
CREATE INDEX "biz_tag_relations_tenant_id_biz_type_tag_item_id_idx" ON "biz_tag_relations"("tenant_id", "biz_type", "tag_item_id");

-- CreateIndex
CREATE INDEX "tag_free_keywords_tenant_id_category_id_hit_count_idx" ON "tag_free_keywords"("tenant_id", "category_id", "hit_count");

-- CreateIndex
CREATE UNIQUE INDEX "tag_free_keywords_tenant_id_id_key" ON "tag_free_keywords"("tenant_id", "id");

-- CreateIndex
CREATE UNIQUE INDEX "tag_free_keywords_tenant_id_category_id_keyword_key" ON "tag_free_keywords"("tenant_id", "category_id", "keyword");

-- CreateIndex
CREATE INDEX "voice_memos_tenant_id_ai_status_updated_at_idx" ON "voice_memos"("tenant_id", "ai_status", "updated_at");

-- CreateIndex
CREATE INDEX "voice_memos_tenant_id_store_id_created_at_idx" ON "voice_memos"("tenant_id", "store_id", "created_at");

-- CreateIndex
CREATE INDEX "voice_memos_tenant_id_creator_user_id_created_at_idx" ON "voice_memos"("tenant_id", "creator_user_id", "created_at");

-- CreateIndex
CREATE UNIQUE INDEX "voice_memos_tenant_id_id_key" ON "voice_memos"("tenant_id", "id");

-- CreateIndex
CREATE UNIQUE INDEX "voice_memos_tenant_id_client_msg_id_key" ON "voice_memos"("tenant_id", "client_msg_id");

-- CreateIndex
CREATE INDEX "memo_cards_tenant_id_memo_id_idx" ON "memo_cards"("tenant_id", "memo_id");

-- CreateIndex
CREATE INDEX "memo_cards_tenant_id_category_id_risk_level_idx" ON "memo_cards"("tenant_id", "category_id", "risk_level");

-- CreateIndex
CREATE UNIQUE INDEX "memo_cards_tenant_id_id_key" ON "memo_cards"("tenant_id", "id");

-- CreateIndex
CREATE INDEX "inspection_sessions_tenant_id_ai_status_updated_at_idx" ON "inspection_sessions"("tenant_id", "ai_status", "updated_at");

-- CreateIndex
CREATE INDEX "inspection_sessions_tenant_id_supervisor_user_id_ai_status_idx" ON "inspection_sessions"("tenant_id", "supervisor_user_id", "ai_status");

-- CreateIndex
CREATE INDEX "inspection_sessions_tenant_id_store_id_created_at_idx" ON "inspection_sessions"("tenant_id", "store_id", "created_at");

-- CreateIndex
CREATE UNIQUE INDEX "inspection_sessions_tenant_id_id_key" ON "inspection_sessions"("tenant_id", "id");

-- CreateIndex
CREATE UNIQUE INDEX "inspection_sessions_tenant_id_client_msg_id_key" ON "inspection_sessions"("tenant_id", "client_msg_id");

-- CreateIndex
CREATE INDEX "inspection_cards_tenant_id_session_id_card_status_idx" ON "inspection_cards"("tenant_id", "session_id", "card_status");

-- CreateIndex
CREATE INDEX "inspection_cards_tenant_id_category_id_risk_level_idx" ON "inspection_cards"("tenant_id", "category_id", "risk_level");

-- CreateIndex
CREATE UNIQUE INDEX "inspection_cards_tenant_id_id_key" ON "inspection_cards"("tenant_id", "id");

-- CreateIndex
CREATE INDEX "inspection_card_targets_tenant_id_user_id_idx" ON "inspection_card_targets"("tenant_id", "user_id");

-- CreateIndex
CREATE UNIQUE INDEX "inspection_card_targets_tenant_id_id_key" ON "inspection_card_targets"("tenant_id", "id");

-- CreateIndex
CREATE UNIQUE INDEX "inspection_card_targets_tenant_id_card_id_user_id_key" ON "inspection_card_targets"("tenant_id", "card_id", "user_id");

-- CreateIndex
CREATE INDEX "action_items_tenant_id_store_id_status_deadline_at_idx" ON "action_items"("tenant_id", "store_id", "status", "deadline_at");

-- CreateIndex
CREATE INDEX "action_items_tenant_id_assignee_user_id_status_deadline_at_idx" ON "action_items"("tenant_id", "assignee_user_id", "status", "deadline_at");

-- CreateIndex
CREATE INDEX "action_items_tenant_id_reviewer_user_id_status_deadline_at_idx" ON "action_items"("tenant_id", "reviewer_user_id", "status", "deadline_at");

-- CreateIndex
CREATE INDEX "action_items_tenant_id_status_deadline_at_idx" ON "action_items"("tenant_id", "status", "deadline_at");

-- CreateIndex
CREATE INDEX "action_items_tenant_id_source_type_source_id_idx" ON "action_items"("tenant_id", "source_type", "source_id");

-- CreateIndex
CREATE UNIQUE INDEX "action_items_tenant_id_id_key" ON "action_items"("tenant_id", "id");

-- CreateIndex
CREATE INDEX "action_item_logs_tenant_id_action_item_id_created_at_idx" ON "action_item_logs"("tenant_id", "action_item_id", "created_at");

-- CreateIndex
CREATE UNIQUE INDEX "action_item_logs_tenant_id_id_key" ON "action_item_logs"("tenant_id", "id");

-- CreateIndex
CREATE INDEX "notification_logs_tenant_id_user_id_channel_is_read_created_idx" ON "notification_logs"("tenant_id", "user_id", "channel", "is_read", "created_at");

-- CreateIndex
CREATE UNIQUE INDEX "notification_logs_tenant_id_id_key" ON "notification_logs"("tenant_id", "id");

-- CreateIndex
CREATE UNIQUE INDEX "notification_logs_tenant_id_user_id_channel_scene_biz_id_bi_key" ON "notification_logs"("tenant_id", "user_id", "channel", "scene", "biz_id", "biz_date");

-- CreateIndex
CREATE UNIQUE INDEX "tenant_rules_tenant_id_key" ON "tenant_rules"("tenant_id");

-- AddForeignKey
ALTER TABLE "regions" ADD CONSTRAINT "regions_tenant_id_parent_id_fkey" FOREIGN KEY ("tenant_id", "parent_id") REFERENCES "regions"("tenant_id", "id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "stores" ADD CONSTRAINT "stores_tenant_id_region_id_fkey" FOREIGN KEY ("tenant_id", "region_id") REFERENCES "regions"("tenant_id", "id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "user_store_roles" ADD CONSTRAINT "user_store_roles_tenant_id_store_id_fkey" FOREIGN KEY ("tenant_id", "store_id") REFERENCES "stores"("tenant_id", "id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "tag_items" ADD CONSTRAINT "tag_items_tenant_id_category_id_fkey" FOREIGN KEY ("tenant_id", "category_id") REFERENCES "tag_categories"("tenant_id", "id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "biz_tag_relations" ADD CONSTRAINT "biz_tag_relations_tenant_id_tag_item_id_fkey" FOREIGN KEY ("tenant_id", "tag_item_id") REFERENCES "tag_items"("tenant_id", "id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "tag_free_keywords" ADD CONSTRAINT "tag_free_keywords_tenant_id_category_id_fkey" FOREIGN KEY ("tenant_id", "category_id") REFERENCES "tag_categories"("tenant_id", "id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "tag_free_keywords" ADD CONSTRAINT "tag_free_keywords_tenant_id_category_id_promoted_tag_id_fkey" FOREIGN KEY ("tenant_id", "category_id", "promoted_tag_id") REFERENCES "tag_items"("tenant_id", "category_id", "id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "voice_memos" ADD CONSTRAINT "voice_memos_tenant_id_store_id_fkey" FOREIGN KEY ("tenant_id", "store_id") REFERENCES "stores"("tenant_id", "id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "memo_cards" ADD CONSTRAINT "memo_cards_tenant_id_category_id_fkey" FOREIGN KEY ("tenant_id", "category_id") REFERENCES "tag_categories"("tenant_id", "id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "memo_cards" ADD CONSTRAINT "memo_cards_tenant_id_action_item_id_fkey" FOREIGN KEY ("tenant_id", "action_item_id") REFERENCES "action_items"("tenant_id", "id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "memo_cards" ADD CONSTRAINT "memo_cards_tenant_id_memo_id_fkey" FOREIGN KEY ("tenant_id", "memo_id") REFERENCES "voice_memos"("tenant_id", "id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "memo_cards" ADD CONSTRAINT "memo_cards_tenant_id_promoted_sop_id_fkey" FOREIGN KEY ("tenant_id", "promoted_sop_id") REFERENCES "action_items"("tenant_id", "id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "inspection_sessions" ADD CONSTRAINT "inspection_sessions_tenant_id_store_id_fkey" FOREIGN KEY ("tenant_id", "store_id") REFERENCES "stores"("tenant_id", "id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "inspection_cards" ADD CONSTRAINT "inspection_cards_tenant_id_category_id_fkey" FOREIGN KEY ("tenant_id", "category_id") REFERENCES "tag_categories"("tenant_id", "id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "inspection_cards" ADD CONSTRAINT "inspection_cards_tenant_id_action_item_id_fkey" FOREIGN KEY ("tenant_id", "action_item_id") REFERENCES "action_items"("tenant_id", "id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "inspection_cards" ADD CONSTRAINT "inspection_cards_tenant_id_session_id_fkey" FOREIGN KEY ("tenant_id", "session_id") REFERENCES "inspection_sessions"("tenant_id", "id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "inspection_card_targets" ADD CONSTRAINT "inspection_card_targets_tenant_id_card_id_fkey" FOREIGN KEY ("tenant_id", "card_id") REFERENCES "inspection_cards"("tenant_id", "id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "action_items" ADD CONSTRAINT "action_items_tenant_id_store_id_fkey" FOREIGN KEY ("tenant_id", "store_id") REFERENCES "stores"("tenant_id", "id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "action_items" ADD CONSTRAINT "action_items_tenant_id_category_id_fkey" FOREIGN KEY ("tenant_id", "category_id") REFERENCES "tag_categories"("tenant_id", "id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "action_items" ADD CONSTRAINT "action_items_tenant_id_promoted_sop_id_fkey" FOREIGN KEY ("tenant_id", "promoted_sop_id") REFERENCES "action_items"("tenant_id", "id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "action_item_logs" ADD CONSTRAINT "action_item_logs_tenant_id_action_item_id_fkey" FOREIGN KEY ("tenant_id", "action_item_id") REFERENCES "action_items"("tenant_id", "id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- Prisma 无法表达的部分索引、检查约束与触发器（冻结契约 0.1.2）。
CREATE UNIQUE INDEX one_active_manager ON user_store_roles(tenant_id, store_id)
  WHERE role_code = 'MANAGER' AND status = 'ACTIVE';
CREATE UNIQUE INDEX one_default_other ON tag_items(tenant_id, category_id)
  WHERE is_default_other;
ALTER TABLE tag_items ADD CONSTRAINT valid_other CHECK (
  is_default_other = (name = '其他') AND (NOT is_default_other OR status = 'ENABLED')
);
ALTER TABLE notification_logs ADD CONSTRAINT subscription_whitelist CHECK (
  channel = 'IN_APP' OR scene IN ('FOOD_SAFETY_DISPATCH','VERIFY_PENDING','OVERDUE_ALERT')
);
ALTER TABLE tenant_rules ADD CONSTRAINT positive_thresholds CHECK (
  least(loss_days, loss_count, sop_days, sop_stores, sop_count, tag_limit) > 0 AND tag_limit <= 20
);
ALTER TABLE notification_logs ADD CONSTRAINT handover_memo_only CHECK (
  scene <> 'HANDOVER_ASSIGNED' OR (channel = 'IN_APP' AND biz_type = 'MEMO_CARD')
);
ALTER TABLE action_items ADD CONSTRAINT action_keywords_array CHECK (
  jsonb_typeof(free_keywords) = 'array'
);
ALTER TABLE inspection_sessions ADD CONSTRAINT manual_mode_preserved CHECK (
  submitted_inspect_mode IS NULL OR inspect_mode IS NOT DISTINCT FROM submitted_inspect_mode
);
CREATE FUNCTION preserve_fixed_fields() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'Protected fields in %', TG_TABLE_NAME USING ERRCODE = '23514';
END $$;
CREATE TRIGGER fixed_categories BEFORE UPDATE OR DELETE ON tag_categories
  FOR EACH ROW WHEN (OLD.is_system_fixed) EXECUTE FUNCTION preserve_fixed_fields();
CREATE TRIGGER protect_other BEFORE DELETE ON tag_items
  FOR EACH ROW WHEN (OLD.is_default_other) EXECUTE FUNCTION preserve_fixed_fields();
CREATE TRIGGER stable_tag BEFORE UPDATE ON tag_items FOR EACH ROW
  WHEN (OLD.id <> NEW.id OR OLD.tenant_id <> NEW.tenant_id OR OLD.category_id <> NEW.category_id
    OR OLD.is_default_other <> NEW.is_default_other) EXECUTE FUNCTION preserve_fixed_fields();
CREATE TRIGGER original_deadline BEFORE UPDATE ON action_items FOR EACH ROW
  WHEN (NEW.original_deadline_at IS DISTINCT FROM OLD.original_deadline_at)
  EXECUTE FUNCTION preserve_fixed_fields();
CREATE TRIGGER stable_inspection_input BEFORE UPDATE ON inspection_sessions FOR EACH ROW
  WHEN (OLD.submitted_inspect_mode IS DISTINCT FROM NEW.submitted_inspect_mode
    OR OLD.submitted_by_user_id <> NEW.submitted_by_user_id
    OR OLD.client_msg_id <> NEW.client_msg_id OR OLD.tenant_id <> NEW.tenant_id
    OR OLD.store_id <> NEW.store_id OR OLD.raw_text <> NEW.raw_text
    OR OLD.image_urls <> NEW.image_urls)
  EXECUTE FUNCTION preserve_fixed_fields();
-- 即使同一毫秒内转出再转回，旧预览也必须失效。
CREATE FUNCTION advance_revision() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.revision := OLD.revision + 1;
  RETURN NEW;
END $$;
CREATE TRIGGER inspection_revision BEFORE UPDATE ON inspection_sessions
  FOR EACH ROW EXECUTE FUNCTION advance_revision();
CREATE TRIGGER action_revision BEFORE UPDATE ON action_items
  FOR EACH ROW EXECUTE FUNCTION advance_revision();
COMMIT;
