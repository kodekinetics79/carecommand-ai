CREATE TABLE "PaymentAuthorityIntent" (
    "id" UUID NOT NULL,
    "tenantId" UUID NOT NULL,
    "branchId" UUID NOT NULL,
    "patientId" UUID,
    "appointmentId" UUID,
    "paymentRequestId" UUID NOT NULL,
    "operation" TEXT NOT NULL,
    "provider" TEXT NOT NULL,
    "providerReference" TEXT,
    "status" TEXT NOT NULL DEFAULT 'pending',
    "attemptCount" INTEGER NOT NULL DEFAULT 0,
    "lastErrorCode" TEXT,
    "requestedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastAttemptAt" TIMESTAMP(3),
    "completedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "PaymentAuthorityIntent_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "PaymentAuthorityIntent_operation_check" CHECK ("operation" IN ('deactivate', 'reconcile_late_settlement')),
    CONSTRAINT "PaymentAuthorityIntent_status_check" CHECK ("status" IN ('pending', 'processing', 'completed', 'failed', 'quarantined'))
);

CREATE UNIQUE INDEX "PaymentAuthorityIntent_paymentRequestId_operation_key"
  ON "PaymentAuthorityIntent"("paymentRequestId", "operation");
CREATE INDEX "PaymentAuthorityIntent_tenantId_status_requestedAt_idx"
  ON "PaymentAuthorityIntent"("tenantId", "status", "requestedAt");
CREATE INDEX "PaymentAuthorityIntent_tenantId_appointmentId_status_idx"
  ON "PaymentAuthorityIntent"("tenantId", "appointmentId", "status");

ALTER TABLE "PaymentAuthorityIntent" ADD CONSTRAINT "PaymentAuthorityIntent_tenantId_fkey"
  FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "PaymentAuthorityIntent" ADD CONSTRAINT "PaymentAuthorityIntent_branchId_fkey"
  FOREIGN KEY ("branchId") REFERENCES "Branch"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "PaymentAuthorityIntent" ADD CONSTRAINT "PaymentAuthorityIntent_patientId_fkey"
  FOREIGN KEY ("patientId") REFERENCES "Patient"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "PaymentAuthorityIntent" ADD CONSTRAINT "PaymentAuthorityIntent_appointmentId_fkey"
  FOREIGN KEY ("appointmentId") REFERENCES "Appointment"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "PaymentAuthorityIntent" ADD CONSTRAINT "PaymentAuthorityIntent_paymentRequestId_fkey"
  FOREIGN KEY ("paymentRequestId") REFERENCES "PaymentRequest"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- All parent references must describe the same tenant-scoped payment
-- authority. Single-column Prisma relations preserve ORM ergonomics, while
-- this database boundary prevents cross-tenant or internally incoherent
-- references through raw SQL and compromised application paths.
CREATE FUNCTION app_enforce_payment_authority_intent_scope()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM "PaymentRequest" request
    WHERE request.id = NEW."paymentRequestId"
      AND request."tenantId" = NEW."tenantId"
      AND request."branchId" = NEW."branchId"
      AND request."patientId" IS NOT DISTINCT FROM NEW."patientId"
      AND request."appointmentId" IS NOT DISTINCT FROM NEW."appointmentId"
  ) THEN
    RAISE EXCEPTION 'payment authority intent scope does not match its payment request'
      USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER "PaymentAuthorityIntent_scope_guard"
BEFORE INSERT OR UPDATE OF "tenantId", "branchId", "patientId", "appointmentId", "paymentRequestId"
ON "PaymentAuthorityIntent"
FOR EACH ROW
EXECUTE FUNCTION app_enforce_payment_authority_intent_scope();

ALTER TABLE "PaymentAuthorityIntent" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "PaymentAuthorityIntent" FORCE ROW LEVEL SECURITY;
CREATE POLICY "PaymentAuthorityIntent_tenant_select" ON "PaymentAuthorityIntent"
  FOR SELECT TO app_rls USING (app_rls_tenant_allowed("tenantId"));
CREATE POLICY "PaymentAuthorityIntent_tenant_insert" ON "PaymentAuthorityIntent"
  FOR INSERT TO app_rls WITH CHECK (app_rls_tenant_allowed("tenantId"));
CREATE POLICY "PaymentAuthorityIntent_tenant_update" ON "PaymentAuthorityIntent"
  FOR UPDATE TO app_rls USING (app_rls_tenant_allowed("tenantId"))
  WITH CHECK (app_rls_tenant_allowed("tenantId"));
CREATE POLICY "PaymentAuthorityIntent_tenant_delete" ON "PaymentAuthorityIntent"
  FOR DELETE TO app_rls USING (app_rls_tenant_allowed("tenantId"));
GRANT SELECT, INSERT, UPDATE, DELETE ON "PaymentAuthorityIntent" TO app_rls;
