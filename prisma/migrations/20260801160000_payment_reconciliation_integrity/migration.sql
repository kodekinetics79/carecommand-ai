-- Payment/revenue integrity: hard money domains, two-person manual
-- reconciliation, and a signed-webhook bootstrap for the pre-reserved internal
-- PaymentRequest id carried in Stripe metadata/client_reference_id.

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
  ADD CONSTRAINT "PaymentRequest_currency_check" CHECK ("currency" ~ '^[A-Z]{3}$');

CREATE UNIQUE INDEX "PaymentRequest_tenantId_id_key"
  ON "PaymentRequest"("tenantId", "id");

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
CREATE INDEX "PaymentReconciliationCase_tenantId_branchId_status_createdAt_idx"
  ON "PaymentReconciliationCase"("tenantId", "branchId", "status", "createdAt");
CREATE INDEX "PaymentReconciliationCase_tenantId_paymentRequestId_status_idx"
  ON "PaymentReconciliationCase"("tenantId", "paymentRequestId", "status");

ALTER TABLE "PaymentReconciliationCase" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "PaymentReconciliationCase" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "PaymentReconciliationCase"
  USING ("tenantId" = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid)
  WITH CHECK ("tenantId" = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid);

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
    GRANT EXECUTE ON FUNCTION app_resolve_stripe_payment_request(text) TO app_rls;
  END IF;
END
$do$;
