-- Payment/revenue integrity: hard money domains, two-person manual
-- reconciliation, and a signed-webhook bootstrap for the pre-reserved internal
-- PaymentRequest id carried in Stripe metadata/client_reference_id.

-- Fail-safe dirty-upgrade preflight. These domains were historically permitted
-- by the base schema. They cannot be repaired without inventing financial facts,
-- so deployment stops before any DDL and identifies the unsafe domain.
DO $preflight$
BEGIN
  IF EXISTS (SELECT 1 FROM "PaymentRequest" WHERE "amount" <= 0) THEN
    RAISE EXCEPTION 'payment_integrity_preflight: PaymentRequest contains non-positive legacy amounts';
  END IF;
  IF EXISTS (SELECT 1 FROM "PaymentRequest" WHERE "currency" !~ '^[A-Z]{3}$') THEN
    RAISE EXCEPTION 'payment_integrity_preflight: PaymentRequest contains invalid legacy currencies';
  END IF;
  IF EXISTS (SELECT 1 FROM "PaymentTransaction" WHERE "amount" <= 0) THEN
    RAISE EXCEPTION 'payment_integrity_preflight: PaymentTransaction contains non-positive legacy amounts';
  END IF;
  IF EXISTS (SELECT 1 FROM "PaymentTransaction" WHERE "currency" !~ '^[A-Z]{3}$') THEN
    RAISE EXCEPTION 'payment_integrity_preflight: PaymentTransaction contains invalid legacy currencies';
  END IF;
  IF EXISTS (
    SELECT 1
    FROM "PaymentRequest" p
    JOIN LATERAL (
      SELECT
        COALESCE(sum(t.amount) FILTER (WHERE t.status IN ('succeeded', 'paid')), 0) AS settled,
        COALESCE(sum(t.amount) FILTER (WHERE t.status = 'refunded'), 0) AS refunded
      FROM "PaymentTransaction" t
      WHERE t."paymentRequestId" = p.id
    ) totals ON true
    WHERE totals.refunded > totals.settled
  ) THEN
    RAISE EXCEPTION 'payment_integrity_preflight: PaymentRequest refunds exceed succeeded/paid settlement totals';
  END IF;
  IF EXISTS (
    SELECT 1
    FROM "PaymentTransaction" t
    JOIN "PaymentRequest" p ON p.id = t."paymentRequestId"
    WHERE t.currency <> p.currency
  ) THEN
    RAISE EXCEPTION 'payment_integrity_preflight: PaymentTransaction currency mismatches its PaymentRequest';
  END IF;
  IF EXISTS (
    SELECT 1 FROM "PatientResponsibilityEstimate"
    WHERE "estimatedInsurancePortion" < 0
       OR "estimatedPatientResponsibility" < 0
       OR "recommendedCollectAmount" < 0
       OR "recommendedCollectAmount" > "estimatedPatientResponsibility"
  ) THEN
    RAISE EXCEPTION 'payment_integrity_preflight: PatientResponsibilityEstimate contains unsafe legacy money facts';
  END IF;
  IF EXISTS (
    SELECT 1 FROM "DepositRequirement"
    WHERE "requiredAmount" < 0 OR "collectedAmount" < 0 OR "collectedAmount" > "requiredAmount"
  ) THEN
    RAISE EXCEPTION 'payment_integrity_preflight: DepositRequirement contains unsafe legacy money facts';
  END IF;
  IF EXISTS (
    SELECT 1 FROM "DepositRequirement"
    WHERE "paymentRequestId" IS NOT NULL
    GROUP BY "paymentRequestId" HAVING count(*) > 1
  ) THEN
    RAISE EXCEPTION 'payment_integrity_preflight: multiple DepositRequirement rows allocate one PaymentRequest';
  END IF;
  IF EXISTS (
    WITH provider_references AS (
      SELECT p."providerReference" AS reference, p.id AS payment_request_id
      FROM "PaymentRequest" p
      WHERE p.mode IN ('live', 'sandbox') AND p."providerReference" ~ '^(cs|pi|ch|dp|re)_'
      UNION ALL
      SELECT t."providerReference", t."paymentRequestId"
      FROM "PaymentTransaction" t
      JOIN "PaymentRequest" p ON p.id = t."paymentRequestId"
      WHERE p.mode IN ('live', 'sandbox') AND t."providerReference" ~ '^(cs|pi|ch|dp|re)_'
    )
    SELECT 1 FROM provider_references GROUP BY reference HAVING count(DISTINCT payment_request_id) > 1
  ) THEN
    RAISE EXCEPTION 'payment_integrity_preflight: one external provider reference maps to multiple PaymentRequests';
  END IF;
END
$preflight$;

ALTER TABLE "PatientResponsibilityEstimate"
  ADD CONSTRAINT "PatientResponsibilityEstimate_nonnegative_money_check"
  CHECK (
    "estimatedInsurancePortion" >= 0
    AND "estimatedPatientResponsibility" >= 0
    AND "recommendedCollectAmount" >= 0
    AND "recommendedCollectAmount" <= "estimatedPatientResponsibility"
  );

ALTER TABLE "PaymentRequest"
  ADD CONSTRAINT "PaymentRequest_positive_amount_check" CHECK ("amount" > 0),
  ADD CONSTRAINT "PaymentRequest_currency_check" CHECK ("currency" ~ '^[A-Z]{3}$'),
  ADD COLUMN "ledgerVersion" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "providerRefundedAmount" DECIMAL(12,2) NOT NULL DEFAULT 0,
  ADD CONSTRAINT "PaymentRequest_provider_refund_check" CHECK ("providerRefundedAmount" >= 0);

CREATE UNIQUE INDEX "PaymentRequest_tenantId_id_key"
  ON "PaymentRequest"("tenantId", "id");

-- Stripe object ids are globally unique. Keep the mutable request row from ever
-- creating a second authority mapping; mock references remain tenant-local test
-- data and are intentionally outside this provider invariant.
CREATE UNIQUE INDEX "PaymentRequest_external_providerReference_key"
  ON "PaymentRequest"("providerReference")
  WHERE mode IN ('live', 'sandbox') AND "providerReference" ~ '^(cs|pi|ch|dp|re)_';

UPDATE "PaymentRequest" p
SET "providerRefundedAmount" = refunds.total
FROM (
  SELECT "paymentRequestId", sum("amount") AS total
  FROM "PaymentTransaction"
  WHERE "paymentRequestId" IS NOT NULL AND "status" = 'refunded'
  GROUP BY "paymentRequestId"
) refunds
WHERE p.id = refunds."paymentRequestId";

CREATE UNIQUE INDEX "DepositRequirement_paymentRequestId_key"
  ON "DepositRequirement"("paymentRequestId");

ALTER TABLE "PaymentTransaction"
  ADD CONSTRAINT "PaymentTransaction_positive_amount_check" CHECK ("amount" > 0),
  ADD CONSTRAINT "PaymentTransaction_currency_check" CHECK ("currency" ~ '^[A-Z]{3}$');

ALTER TABLE "DepositRule"
  ADD CONSTRAINT "DepositRule_amount_check" CHECK ("amountValue" >= 0),
  ADD CONSTRAINT "DepositRule_amount_type_check" CHECK ("amountType" IN ('fixed', 'fixed_amount', 'percentage', 'none')),
  ADD CONSTRAINT "DepositRule_due_timing_check" CHECK ("dueTiming" IN ('at_booking', 'before_visit', 'manual')),
  ADD CONSTRAINT "DepositRule_cancellation_window_check" CHECK ("cancellationWindowHours" >= 0);

ALTER TABLE "DepositRequirement"
  ADD CONSTRAINT "DepositRequirement_money_check"
  CHECK ("requiredAmount" >= 0 AND "collectedAmount" >= 0 AND "collectedAmount" <= "requiredAmount");

CREATE TABLE "PaymentReconciliationCase" (
  "id" UUID NOT NULL,
  "tenantId" UUID NOT NULL,
  "branchId" UUID NOT NULL,
  "paymentRequestId" UUID NOT NULL,
  "amount" DECIMAL(12,2) NOT NULL,
  "currency" VARCHAR(3) NOT NULL DEFAULT 'USD',
  "evidenceReference" VARCHAR(160) NOT NULL,
  "note" VARCHAR(500) NOT NULL,
  "status" VARCHAR(32) NOT NULL DEFAULT 'pending_review',
  "requestedByUserId" UUID NOT NULL,
  "paymentLedgerVersion" INTEGER NOT NULL,
  "reviewedByUserId" UUID,
  "reviewNote" VARCHAR(500),
  "reviewedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "PaymentReconciliationCase_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "PaymentReconciliationCase_positive_amount_check" CHECK ("amount" > 0),
  CONSTRAINT "PaymentReconciliationCase_currency_check" CHECK ("currency" ~ '^[A-Z]{3}$'),
  CONSTRAINT "PaymentReconciliationCase_status_check" CHECK ("status" IN ('pending_review', 'approved', 'rejected', 'cancelled')),
  CONSTRAINT "PaymentReconciliationCase_review_check" CHECK (
    ("status" = 'pending_review' AND "reviewedByUserId" IS NULL AND "reviewedAt" IS NULL)
    OR ("status" IN ('approved', 'rejected') AND "reviewedByUserId" IS NOT NULL AND "reviewedAt" IS NOT NULL)
    OR ("status" = 'cancelled')
  ),
  CONSTRAINT "PaymentReconciliationCase_distinct_reviewer_check" CHECK ("reviewedByUserId" IS NULL OR "reviewedByUserId" <> "requestedByUserId"),
  CONSTRAINT "PaymentReconciliationCase_tenant_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "PaymentReconciliationCase_branch_fkey" FOREIGN KEY ("tenantId", "branchId") REFERENCES "Branch"("tenantId", "id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "PaymentReconciliationCase_request_fkey" FOREIGN KEY ("tenantId", "paymentRequestId") REFERENCES "PaymentRequest"("tenantId", "id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "PaymentReconciliationCase_requester_fkey" FOREIGN KEY ("tenantId", "requestedByUserId") REFERENCES "User"("tenantId", "id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "PaymentReconciliationCase_reviewer_fkey" FOREIGN KEY ("tenantId", "reviewedByUserId") REFERENCES "User"("tenantId", "id") ON DELETE RESTRICT ON UPDATE CASCADE
);

CREATE UNIQUE INDEX "PaymentReconciliationCase_tenantId_evidenceReference_key"
  ON "PaymentReconciliationCase"("tenantId", "evidenceReference");
CREATE INDEX "PaymentReconciliationCase_tenantId_branchId_status_createdA_idx"
  ON "PaymentReconciliationCase"("tenantId", "branchId", "status", "createdAt");
CREATE INDEX "PaymentReconciliationCase_tenantId_paymentRequestId_status_idx"
  ON "PaymentReconciliationCase"("tenantId", "paymentRequestId", "status");

ALTER TABLE "PaymentReconciliationCase" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "PaymentReconciliationCase" FORCE ROW LEVEL SECURITY;
CREATE POLICY "PaymentReconciliationCase_select" ON "PaymentReconciliationCase" FOR SELECT TO app_rls USING (app_rls_tenant_allowed("tenantId"));
CREATE POLICY "PaymentReconciliationCase_insert" ON "PaymentReconciliationCase" FOR INSERT TO app_rls WITH CHECK (app_rls_tenant_allowed("tenantId"));
CREATE POLICY "PaymentReconciliationCase_update" ON "PaymentReconciliationCase" FOR UPDATE TO app_rls USING (app_rls_tenant_allowed("tenantId")) WITH CHECK (app_rls_tenant_allowed("tenantId"));
CREATE POLICY "PaymentReconciliationCase_delete" ON "PaymentReconciliationCase" FOR DELETE TO app_rls USING (app_rls_tenant_allowed("tenantId"));

CREATE TABLE "PaymentOperationCase" (
  "id" UUID NOT NULL,
  "tenantId" UUID NOT NULL,
  "branchId" UUID NOT NULL,
  "paymentRequestId" UUID NOT NULL,
  "kind" VARCHAR(40) NOT NULL,
  "status" VARCHAR(40) NOT NULL,
  "amount" DECIMAL(12,2) NOT NULL,
  "currency" VARCHAR(3) NOT NULL,
  "reason" VARCHAR(500) NOT NULL,
  "evidence" JSONB,
  "deadlineAt" TIMESTAMP(3),
  "providerReference" VARCHAR(255),
  "providerEventId" VARCHAR(255),
  "requestedByUserId" UUID,
  "approvedByUserId" UUID,
  "approvedAt" TIMESTAMP(3),
  "initiatedAt" TIMESTAMP(3),
  "completedAt" TIMESTAMP(3),
  "fanoutStatus" VARCHAR(32) NOT NULL DEFAULT 'not_required',
  "lastErrorCode" VARCHAR(120),
  "version" INTEGER NOT NULL DEFAULT 1,
  "paymentLedgerVersion" INTEGER NOT NULL,
  "providerTargetAmount" DECIMAL(12,2) NOT NULL DEFAULT 0,
  "providerAppliedAmount" DECIMAL(12,2) NOT NULL DEFAULT 0,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "PaymentOperationCase_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "PaymentOperationCase_kind_check" CHECK ("kind" IN ('refund', 'dispute', 'provider_session_cancellation')),
  CONSTRAINT "PaymentOperationCase_status_check" CHECK ("status" IN ('requested', 'approved', 'provider_dispatching', 'provider_pending', 'provider_failed', 'failed', 'succeeded', 'needs_response', 'response_ready', 'submitted', 'won', 'lost', 'cancelled')),
  CONSTRAINT "PaymentOperationCase_money_check" CHECK ("amount" >= 0 AND "currency" ~ '^[A-Z]{3}$'),
  CONSTRAINT "PaymentOperationCase_provider_amount_check" CHECK ("providerTargetAmount" >= 0 AND "providerAppliedAmount" >= 0 AND "providerAppliedAmount" <= "amount"),
  CONSTRAINT "PaymentOperationCase_fanout_check" CHECK ("fanoutStatus" IN ('not_required', 'pending', 'failed', 'completed')),
  CONSTRAINT "PaymentOperationCase_version_check" CHECK ("version" > 0 AND "paymentLedgerVersion" >= 0),
  CONSTRAINT "PaymentOperationCase_distinct_approver_check" CHECK ("approvedByUserId" IS NULL OR "approvedByUserId" IS DISTINCT FROM "requestedByUserId"),
  CONSTRAINT "PaymentOperationCase_tenant_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "PaymentOperationCase_branch_fkey" FOREIGN KEY ("tenantId", "branchId") REFERENCES "Branch"("tenantId", "id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "PaymentOperationCase_request_fkey" FOREIGN KEY ("tenantId", "paymentRequestId") REFERENCES "PaymentRequest"("tenantId", "id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "PaymentOperationCase_requester_fkey" FOREIGN KEY ("tenantId", "requestedByUserId") REFERENCES "User"("tenantId", "id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "PaymentOperationCase_approver_fkey" FOREIGN KEY ("tenantId", "approvedByUserId") REFERENCES "User"("tenantId", "id") ON DELETE RESTRICT ON UPDATE CASCADE
);

CREATE UNIQUE INDEX "PaymentOperationCase_tenantId_providerEventId_key" ON "PaymentOperationCase"("tenantId", "providerEventId");
CREATE INDEX "PaymentOperationCase_tenantId_branchId_status_createdAt_idx" ON "PaymentOperationCase"("tenantId", "branchId", "status", "createdAt");
CREATE INDEX "PaymentOperationCase_tenantId_paymentRequestId_kind_status_idx" ON "PaymentOperationCase"("tenantId", "paymentRequestId", "kind", "status");
ALTER TABLE "PaymentOperationCase" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "PaymentOperationCase" FORCE ROW LEVEL SECURITY;
CREATE POLICY "PaymentOperationCase_select" ON "PaymentOperationCase" FOR SELECT TO app_rls USING (app_rls_tenant_allowed("tenantId"));
CREATE POLICY "PaymentOperationCase_insert" ON "PaymentOperationCase" FOR INSERT TO app_rls WITH CHECK (app_rls_tenant_allowed("tenantId"));
CREATE POLICY "PaymentOperationCase_update" ON "PaymentOperationCase" FOR UPDATE TO app_rls USING (app_rls_tenant_allowed("tenantId")) WITH CHECK (app_rls_tenant_allowed("tenantId"));
CREATE POLICY "PaymentOperationCase_delete" ON "PaymentOperationCase" FOR DELETE TO app_rls USING (app_rls_tenant_allowed("tenantId"));

-- Stripe uses different immutable identifiers for the same payment lifecycle.
-- Persist the cs_/pi_/ch_/dp_/re_ aliases learned from signed provider facts so
-- later refunds/disputes can resolve without trusting optional metadata.
CREATE TABLE "PaymentProviderReference" (
  "id" UUID NOT NULL,
  "tenantId" UUID NOT NULL,
  "paymentRequestId" UUID NOT NULL,
  "provider" VARCHAR(32) NOT NULL,
  "reference" VARCHAR(255) NOT NULL,
  "referenceType" VARCHAR(40) NOT NULL,
  "sourceEventId" VARCHAR(255),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "PaymentProviderReference_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "PaymentProviderReference_provider_check" CHECK ("provider" IN ('stripe')),
  CONSTRAINT "PaymentProviderReference_reference_check" CHECK ("reference" ~ '^(cs|pi|ch|dp|re)_'),
  CONSTRAINT "PaymentProviderReference_type_check" CHECK ("referenceType" IN ('checkout_session', 'payment_intent', 'charge', 'dispute', 'refund')),
  CONSTRAINT "PaymentProviderReference_tenant_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "PaymentProviderReference_request_fkey" FOREIGN KEY ("tenantId", "paymentRequestId") REFERENCES "PaymentRequest"("tenantId", "id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE UNIQUE INDEX "PaymentProviderReference_provider_reference_key" ON "PaymentProviderReference"("provider", "reference");
CREATE INDEX "PaymentProviderReference_tenantId_paymentRequestId_referenc_idx" ON "PaymentProviderReference"("tenantId", "paymentRequestId", "referenceType");

INSERT INTO "PaymentProviderReference" ("id", "tenantId", "paymentRequestId", "provider", "reference", "referenceType", "createdAt", "updatedAt")
SELECT gen_random_uuid(), refs."tenantId", refs."paymentRequestId", 'stripe', refs.reference,
  CASE
    WHEN refs.reference LIKE 'cs\_%' ESCAPE '\' THEN 'checkout_session'
    WHEN refs.reference LIKE 'pi\_%' ESCAPE '\' THEN 'payment_intent'
    WHEN refs.reference LIKE 'ch\_%' ESCAPE '\' THEN 'charge'
    WHEN refs.reference LIKE 'dp\_%' ESCAPE '\' THEN 'dispute'
    ELSE 'refund'
  END,
  CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
FROM (
  SELECT DISTINCT ON (source.reference)
    source."tenantId", source."paymentRequestId", source.reference
  FROM (
    SELECT p."tenantId", p.id AS "paymentRequestId", p."providerReference" AS reference
    FROM "PaymentRequest" p
    WHERE p.mode IN ('live', 'sandbox') AND p."providerReference" ~ '^(cs|pi|ch|dp|re)_'
    UNION ALL
    SELECT p."tenantId", t."paymentRequestId", t."providerReference"
    FROM "PaymentTransaction" t
    JOIN "PaymentRequest" p ON p.id = t."paymentRequestId"
    WHERE p.mode IN ('live', 'sandbox') AND t."providerReference" ~ '^(cs|pi|ch|dp|re)_'
  ) source
  ORDER BY source.reference, source."paymentRequestId"
) refs;

ALTER TABLE "PaymentProviderReference" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "PaymentProviderReference" FORCE ROW LEVEL SECURITY;
CREATE POLICY "PaymentProviderReference_select" ON "PaymentProviderReference" FOR SELECT TO app_rls USING (app_rls_tenant_allowed("tenantId"));
CREATE POLICY "PaymentProviderReference_insert" ON "PaymentProviderReference" FOR INSERT TO app_rls WITH CHECK (app_rls_tenant_allowed("tenantId"));

CREATE OR REPLACE FUNCTION app_resolve_stripe_provider_reference(lookup_value text)
RETURNS TABLE(tenant_id uuid, resource_id uuid)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
SET row_security = off
AS $fn$
  WITH alias_matches AS (
    SELECT a."tenantId", a."paymentRequestId"
    FROM public."PaymentProviderReference" a
    JOIN public."Tenant" t ON t.id = a."tenantId" AND t.status = 'active'
    WHERE a.provider = 'stripe' AND a.reference = lookup_value
  ), direct_matches AS (
    SELECT p."tenantId", p.id
    FROM public."PaymentRequest" p
    JOIN public."Tenant" t ON t.id = p."tenantId" AND t.status = 'active'
    WHERE p.mode IN ('live', 'sandbox') AND p."providerReference" = lookup_value
  )
  SELECT a."tenantId", a."paymentRequestId"
  FROM alias_matches a
  WHERE (SELECT count(*) FROM alias_matches) = 1
  UNION ALL
  SELECT d."tenantId", d.id
  FROM direct_matches d
  WHERE NOT EXISTS (SELECT 1 FROM alias_matches)
    AND (SELECT count(*) FROM direct_matches) = 1
$fn$;

REVOKE ALL ON FUNCTION app_resolve_stripe_provider_reference(text) FROM PUBLIC;

-- The request id is not tenant authority by itself. The caller first verifies
-- Stripe's HMAC over the exact raw body, then this SECURITY DEFINER resolver
-- admits a single active-tenant mapping and tenant context is established.
CREATE OR REPLACE FUNCTION app_resolve_stripe_payment_request(lookup_value text)
RETURNS TABLE(tenant_id uuid, resource_id uuid)
LANGUAGE sql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $fn$
  SELECT p."tenantId", p.id
  FROM public."PaymentRequest" p
  JOIN public."Tenant" t ON t.id = p."tenantId" AND t.status = 'active'
  WHERE p.id::text = lookup_value
  LIMIT 1
$fn$;

REVOKE ALL ON FUNCTION app_resolve_stripe_payment_request(text) FROM PUBLIC;
DO $do$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_rls') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE "PaymentReconciliationCase" TO app_rls;
    GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE "PaymentOperationCase" TO app_rls;
    GRANT SELECT, INSERT ON TABLE "PaymentProviderReference" TO app_rls;
    GRANT EXECUTE ON FUNCTION app_resolve_stripe_payment_request(text) TO app_rls;
    GRANT EXECUTE ON FUNCTION app_resolve_stripe_provider_reference(text) TO app_rls;
  END IF;
END
$do$;
