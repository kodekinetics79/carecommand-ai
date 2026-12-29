-- Idempotent replay for the mutating platform pilot operations.
--
-- IdempotencyKey stored only a resultId, which cannot answer a replay: the test
-- that specifies this contract edits the created row out from under the
-- operation and then demands the ORIGINAL response back, so the emitted body has
-- to be stored rather than re-derived.
--
-- Additive and reversible by construction: every column is NULLABLE with no
-- DEFAULT, so there is no table rewrite and no NOT NULL that could reject an
-- existing row. The campaign-delivery webhook and receptionist live tools claim
-- keys in this same table and are untouched. Table-level grants already cover
-- new columns, and the table's four RLS policies (TO app_rls, predicated on
-- app_rls_tenant_allowed("tenantId")) apply unchanged -- no grant or policy
-- change is needed or wanted here.
--
-- responseBody is PHI-bearing: a pilot import receipt embeds sample rows from
-- the operator's CSV. expiresAt bounds it, and the compliance queue's
-- pilot-receipt-expiry job purges rows past it.
ALTER TABLE "IdempotencyKey" ADD COLUMN "requestFingerprint" TEXT;
ALTER TABLE "IdempotencyKey" ADD COLUMN "responseStatus" INTEGER;
ALTER TABLE "IdempotencyKey" ADD COLUMN "responseBody" TEXT;
ALTER TABLE "IdempotencyKey" ADD COLUMN "inFlightUntil" TIMESTAMP(3);
ALTER TABLE "IdempotencyKey" ADD COLUMN "completedAt" TIMESTAMP(3);
ALTER TABLE "IdempotencyKey" ADD COLUMN "expiresAt" TIMESTAMP(3);

-- Supports the retention sweep. Plain Prisma index name on purpose: the
-- rls_fk_/rls_ix_/rls_uq_ prefixes are counted by TENANT_INTEGRITY_MANIFEST.
CREATE INDEX "IdempotencyKey_expiresAt_idx" ON "IdempotencyKey"("expiresAt");
