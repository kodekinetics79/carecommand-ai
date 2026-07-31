SET lock_timeout = '5s';
SET statement_timeout = '30s';

CREATE TYPE "ReceptionistProviderReconciliationStatus" AS ENUM ('NONE', 'REQUIRED', 'RESOLVED');

ALTER TABLE "ReceptionistCallLog"
  ADD COLUMN "providerReconciliationStatus" "ReceptionistProviderReconciliationStatus" NOT NULL DEFAULT 'NONE',
  ADD COLUMN "providerReconciliationRequiredAt" TIMESTAMP(3),
  ADD COLUMN "providerReconciledAt" TIMESTAMP(3),
  ADD COLUMN "providerReconciliationEvidence" JSONB;

ALTER TABLE "ReceptionistCallLog"
  ADD CONSTRAINT "ReceptionistCallLog_provider_reconciliation_state_check"
  CHECK (
    (
      "providerReconciliationStatus" = 'NONE'
      AND "providerReconciliationRequiredAt" IS NULL
      AND "providerReconciledAt" IS NULL
      AND "providerReconciliationEvidence" IS NULL
    )
    OR (
      "providerReconciliationStatus" = 'REQUIRED'
      AND "providerReconciliationRequiredAt" IS NOT NULL
      AND "providerReconciledAt" IS NULL
      AND "providerReconciliationEvidence" IS NULL
    )
    OR (
      "providerReconciliationStatus" = 'RESOLVED'
      AND "providerReconciliationRequiredAt" IS NOT NULL
      AND "providerReconciledAt" IS NOT NULL
      AND "providerReconciliationEvidence" IS NOT NULL
    )
  ) NOT VALID;

ALTER TABLE "ReceptionistCallLog"
  VALIDATE CONSTRAINT "ReceptionistCallLog_provider_reconciliation_state_check";

CREATE INDEX "ReceptionistCallLog_provider_reconciliation_idx"
  ON "ReceptionistCallLog" ("tenantId", "providerReconciliationStatus", "createdAt");

CREATE OR REPLACE FUNCTION app_guard_receptionist_provider_reconciliation()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $fn$
BEGIN
  IF OLD."providerReconciliationStatus" = 'RESOLVED' AND (
    NEW."providerReconciliationStatus" IS DISTINCT FROM OLD."providerReconciliationStatus"
    OR NEW."providerReconciliationRequiredAt" IS DISTINCT FROM OLD."providerReconciliationRequiredAt"
    OR NEW."providerReconciledAt" IS DISTINCT FROM OLD."providerReconciledAt"
    OR NEW."providerReconciliationEvidence" IS DISTINCT FROM OLD."providerReconciliationEvidence"
  ) THEN
    RAISE EXCEPTION 'resolved provider reconciliation evidence is immutable';
  END IF;
  IF OLD."providerReconciliationStatus" = 'REQUIRED'
     AND NEW."providerReconciliationStatus" = 'NONE' THEN
    RAISE EXCEPTION 'required provider reconciliation cannot be cleared without attestation';
  END IF;
  IF OLD."providerReconciliationRequiredAt" IS NOT NULL
     AND NEW."providerReconciliationRequiredAt" IS DISTINCT FROM OLD."providerReconciliationRequiredAt" THEN
    RAISE EXCEPTION 'provider reconciliation requirement timestamp is immutable';
  END IF;
  IF OLD."providerReconciledAt" IS NOT NULL AND (
    NEW."providerReconciledAt" IS DISTINCT FROM OLD."providerReconciledAt"
    OR NEW."providerReconciliationEvidence" IS DISTINCT FROM OLD."providerReconciliationEvidence"
  ) THEN
    RAISE EXCEPTION 'provider reconciliation attestation is immutable';
  END IF;
  RETURN NEW;
END
$fn$;

DROP TRIGGER IF EXISTS "ReceptionistCallLog_provider_reconciliation_guard" ON "ReceptionistCallLog";
CREATE TRIGGER "ReceptionistCallLog_provider_reconciliation_guard"
BEFORE UPDATE OF
  "providerReconciliationStatus",
  "providerReconciliationRequiredAt",
  "providerReconciledAt",
  "providerReconciliationEvidence"
ON "ReceptionistCallLog"
FOR EACH ROW
EXECUTE FUNCTION app_guard_receptionist_provider_reconciliation();

REVOKE ALL ON FUNCTION app_guard_receptionist_provider_reconciliation() FROM PUBLIC;
