-- CreateSchema
CREATE SCHEMA IF NOT EXISTS "public";

-- CreateEnum
CREATE TYPE "StoreLifecycleStage" AS ENUM ('PREPARING', 'RAMP_UP', 'REGULAR');

-- CreateEnum
CREATE TYPE "RiskLevel" AS ENUM ('FOOD_SAFETY_REDLINE', 'NORMAL_ISSUE', 'NEUTRAL', 'POSITIVE');

-- CreateEnum
CREATE TYPE "InspectMode" AS ENUM ('ONSITE', 'REMOTE');

-- CreateEnum
CREATE TYPE "ActionItemType" AS ENUM ('COMPLIANCE_FIX', 'ACTION_PLAN', 'SOP_SUGGESTION', 'NEW_STORE_PREP');

-- CreateEnum
CREATE TYPE "ActionItemStatus" AS ENUM ('TODO', 'IN_PROGRESS_OR_VERIFY', 'DONE', 'CLOSED');

-- CreateTable
CREATE TABLE "system_audit_logs" (
    "id" UUID NOT NULL,
    "tenant_id" VARCHAR(64) NOT NULL,
    "operator_id" VARCHAR(64),
    "operator_name" VARCHAR(128),
    "action" VARCHAR(64) NOT NULL,
    "resource_type" VARCHAR(64) NOT NULL,
    "resource_id" VARCHAR(64),
    "request_id" VARCHAR(64),
    "metadata" JSONB,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "system_audit_logs_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "system_audit_logs_tenant_id_created_at_idx" ON "system_audit_logs"("tenant_id", "created_at");

-- CreateIndex
CREATE INDEX "system_audit_logs_tenant_id_resource_type_resource_id_idx" ON "system_audit_logs"("tenant_id", "resource_type", "resource_id");
