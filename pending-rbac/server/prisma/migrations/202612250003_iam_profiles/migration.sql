-- CreateTable
CREATE TABLE "business_profiles" (
    "tenant_id" UUID NOT NULL,
    "account_id" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "business_profiles_pkey" PRIMARY KEY ("tenant_id","account_id")
);

-- CreateTable
CREATE TABLE "invitation_receipts" (
    "tenant_id" UUID NOT NULL,
    "account_id" UUID NOT NULL,
    "invitation_id" UUID NOT NULL,
    "granted_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "revoked_at" TIMESTAMPTZ(6),

    CONSTRAINT "invitation_receipts_pkey" PRIMARY KEY ("tenant_id","account_id","invitation_id")
);

-- AddForeignKey
ALTER TABLE "invitation_receipts" ADD CONSTRAINT "invitation_receipts_tenant_id_account_id_fkey" FOREIGN KEY ("tenant_id", "account_id") REFERENCES "business_profiles"("tenant_id", "account_id") ON DELETE RESTRICT ON UPDATE CASCADE;

