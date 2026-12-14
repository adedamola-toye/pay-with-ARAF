-- Persistent ARAF customer identity, dashboard sessions, acquisition attribution and immutable acceptance evidence.
-- Backward compatible: only adds nullable/defaulted columns and new tables. Existing production rows are preserved.

ALTER TABLE "customers"
  ADD COLUMN "customerCode"   TEXT,
  ADD COLUMN "accountStatus"  TEXT NOT NULL DEFAULT 'ACTIVE',
  ADD COLUMN "registeredAt"   TIMESTAMP(3),
  ADD COLUMN "middleName"     TEXT,
  ADD COLUMN "phoneEncrypted" TEXT;
CREATE UNIQUE INDEX "customers_customerCode_key" ON "customers"("customerCode");

CREATE TABLE "customer_auth_profiles" (
  "id" TEXT NOT NULL,
  "customerId" TEXT NOT NULL,
  "passwordHash" TEXT,
  "failedAttempts" INTEGER NOT NULL DEFAULT 0,
  "lockedUntil" TIMESTAMP(3),
  "lastLoginAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "customer_auth_profiles_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "customer_auth_profiles_customerId_key" ON "customer_auth_profiles"("customerId");
ALTER TABLE "customer_auth_profiles" ADD CONSTRAINT "customer_auth_profiles_customerId_fkey" FOREIGN KEY ("customerId") REFERENCES "customers"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

CREATE TABLE "customer_acquisitions" (
  "id" TEXT NOT NULL,
  "customerId" TEXT NOT NULL,
  "environment" "Environment" NOT NULL,
  "partnerId" TEXT NOT NULL,
  "originCheckoutSessionId" TEXT NOT NULL,
  "channel" TEXT NOT NULL DEFAULT 'MERCHANT_CHECKOUT',
  "firstApplicationId" TEXT NOT NULL,
  "firstBookedApplicationId" TEXT,
  "registeredAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "customer_acquisitions_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "customer_acquisitions_customerId_key" ON "customer_acquisitions"("customerId");
CREATE INDEX "customer_acquisitions_partnerId_environment_registeredAt_idx" ON "customer_acquisitions"("partnerId", "environment", "registeredAt");
ALTER TABLE "customer_acquisitions" ADD CONSTRAINT "customer_acquisitions_customerId_fkey" FOREIGN KEY ("customerId") REFERENCES "customers"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

CREATE TABLE "customer_merchant_relationships" (
  "id" TEXT NOT NULL,
  "customerId" TEXT NOT NULL,
  "partnerId" TEXT NOT NULL,
  "environment" "Environment" NOT NULL,
  "firstApplicationId" TEXT NOT NULL,
  "firstSeenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "lastSeenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "customer_merchant_relationships_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "customer_merchant_relationships_customerId_partnerId_environment_key" ON "customer_merchant_relationships"("customerId", "partnerId", "environment");
CREATE INDEX "customer_merchant_relationships_partnerId_environment_idx" ON "customer_merchant_relationships"("partnerId", "environment");
ALTER TABLE "customer_merchant_relationships" ADD CONSTRAINT "customer_merchant_relationships_customerId_fkey" FOREIGN KEY ("customerId") REFERENCES "customers"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

CREATE TABLE "customer_portal_sessions" (
  "id" TEXT NOT NULL,
  "customerId" TEXT NOT NULL,
  "tokenHash" TEXT NOT NULL,
  "csrfTokenHash" TEXT NOT NULL,
  "authMethod" TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "lastActivityAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "expiresAt" TIMESTAMP(3) NOT NULL,
  "revokedAt" TIMESTAMP(3),
  CONSTRAINT "customer_portal_sessions_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "customer_portal_sessions_tokenHash_key" ON "customer_portal_sessions"("tokenHash");
CREATE INDEX "customer_portal_sessions_customerId_idx" ON "customer_portal_sessions"("customerId");

CREATE TABLE "customer_login_challenges" (
  "id" TEXT NOT NULL,
  "environment" "Environment" NOT NULL,
  "customerId" TEXT,
  "identifierHash" TEXT NOT NULL,
  "codeHash" TEXT NOT NULL,
  "attempts" INTEGER NOT NULL DEFAULT 0,
  "expiresAt" TIMESTAMP(3) NOT NULL,
  "consumedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "customer_login_challenges_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "customer_login_challenges_identifierHash_createdAt_idx" ON "customer_login_challenges"("identifierHash", "createdAt");

CREATE TABLE "document_versions" (
  "id" TEXT NOT NULL,
  "docType" TEXT NOT NULL,
  "version" TEXT NOT NULL,
  "content" TEXT NOT NULL,
  "contentHash" TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "document_versions_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "document_versions_docType_version_key" ON "document_versions"("docType", "version");

CREATE TABLE "acceptance_records" (
  "id" TEXT NOT NULL,
  "reference" TEXT NOT NULL,
  "environment" "Environment" NOT NULL,
  "customerId" TEXT NOT NULL,
  "applicationId" TEXT,
  "checkoutSessionId" TEXT,
  "acceptanceType" TEXT NOT NULL,
  "documentType" TEXT NOT NULL,
  "documentVersion" TEXT NOT NULL,
  "documentHash" TEXT NOT NULL,
  "snapshot" TEXT NOT NULL,
  "authMethod" TEXT NOT NULL,
  "otpReference" TEXT,
  "sessionRef" TEXT,
  "policyVersion" TEXT,
  "status" TEXT NOT NULL DEFAULT 'ACCEPTED',
  "ipAddress" TEXT,
  "userAgent" TEXT,
  "recordHash" TEXT NOT NULL,
  "acceptedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "acceptance_records_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "acceptance_records_reference_key" ON "acceptance_records"("reference");
CREATE INDEX "acceptance_records_customerId_idx" ON "acceptance_records"("customerId");
CREATE INDEX "acceptance_records_applicationId_idx" ON "acceptance_records"("applicationId");

-- Acceptance evidence and published document text can never be altered or removed (araf_forbid_mutation from the integrity migration).
CREATE TRIGGER acceptance_records_append_only BEFORE UPDATE OR DELETE ON "acceptance_records"
  FOR EACH ROW EXECUTE FUNCTION araf_forbid_mutation();
CREATE TRIGGER document_versions_append_only BEFORE UPDATE OR DELETE ON "document_versions"
  FOR EACH ROW EXECUTE FUNCTION araf_forbid_mutation();

-- Backfill: give every existing customer a unique code and registration date. No accounts are merged and no
-- identity data is changed; existing customers simply gain the persistent ARAF identity.
UPDATE "customers"
SET "customerCode" = 'ARAF-C-' || upper(substr(md5("id"), 1, 12)),
    "registeredAt" = "createdAt"
WHERE "customerCode" IS NULL;
