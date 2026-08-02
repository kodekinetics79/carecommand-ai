ALTER TABLE "ReceptionistCallLog"
  ADD COLUMN IF NOT EXISTS "providerAgentId" text,
  ADD COLUMN IF NOT EXISTS "providerAgentVersion" integer;

DO $migration$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = '"ReceptionistCallLog"'::regclass
      AND conname = 'ReceptionistCallLog_provider_deployment_pair_check'
  ) THEN
    ALTER TABLE "ReceptionistCallLog"
      ADD CONSTRAINT "ReceptionistCallLog_provider_deployment_pair_check"
      CHECK (("providerAgentId" IS NULL) = ("providerAgentVersion" IS NULL));
  END IF;
END
$migration$;

CREATE INDEX IF NOT EXISTS "ReceptionistCallLog_provider_deployment_idx"
  ON "ReceptionistCallLog" ("tenantId", "providerAgentId", "providerAgentVersion");

ALTER TABLE "ReceptionistCallLegalHold"
  ADD COLUMN IF NOT EXISTS "policyVersion" text NOT NULL DEFAULT 'legacy-v1',
  ADD COLUMN IF NOT EXISTS "version" integer NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS "reconciliationRequired" boolean NOT NULL DEFAULT false;

-- The preceding schema allowed unbounded/blank authority fields and allowed
-- ACTIVE/RELEASED rows with contradictory release metadata. Preserve the exact
-- legacy values in immutable AuditEvent receipts before normalizing anything.
-- An unprovable release fails closed to ACTIVE; no placeholder is represented
-- as verified legal authority. The explicit reconciliation flag and urgent task
-- require an OWNER/ADMIN to attest fresh authority through the governed API.
CREATE TEMP TABLE receptionist_legacy_hold_reconciliation_plan ON COMMIT DROP AS
SELECT
  hold.id,
  hold."tenantId",
  hold.reason AS original_reason,
  hold.authority AS original_authority,
  hold.status::text AS original_status,
  hold."releasedAt" AS original_released_at,
  hold."releasedByUserId" AS original_released_by_user_id,
  hold."releaseReason" AS original_release_reason,
  hold."updatedAt" AS original_updated_at,
  array_remove(ARRAY[
    CASE WHEN length(btrim(hold.reason)) NOT BETWEEN 10 AND 1000 THEN 'invalid_reason' END,
    CASE WHEN length(btrim(hold.authority)) NOT BETWEEN 3 AND 200 THEN 'invalid_authority' END,
    CASE WHEN hold.status = 'ACTIVE' AND (
      hold."releasedAt" IS NOT NULL OR hold."releasedByUserId" IS NOT NULL OR hold."releaseReason" IS NOT NULL
    ) THEN 'active_with_release_metadata' END,
    CASE WHEN hold.status = 'RELEASED' AND hold."releasedAt" IS NULL THEN 'released_without_timestamp' END,
    CASE WHEN hold.status = 'RELEASED' AND (hold."releaseReason" IS NULL
      OR length(btrim(hold."releaseReason")) NOT BETWEEN 10 AND 1000)
      THEN 'released_without_valid_reason' END,
    CASE WHEN hold.status = 'RELEASED' AND hold."releasedByUserId" IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM "User" actor
      WHERE actor.id = hold."releasedByUserId" AND actor."tenantId" = hold."tenantId"
    ) THEN 'released_by_unbound_actor' END
  ], NULL)::text[] AS issues
FROM "ReceptionistCallLegalHold" hold
WHERE hold."reconciliationRequired" = false
  AND (
    length(btrim(hold.reason)) NOT BETWEEN 10 AND 1000
    OR length(btrim(hold.authority)) NOT BETWEEN 3 AND 200
    OR (hold.status = 'ACTIVE' AND (
      hold."releasedAt" IS NOT NULL OR hold."releasedByUserId" IS NOT NULL OR hold."releaseReason" IS NOT NULL
    ))
    OR (hold.status = 'RELEASED' AND (
      hold."releasedAt" IS NULL
      OR hold."releaseReason" IS NULL
      OR length(btrim(hold."releaseReason")) NOT BETWEEN 10 AND 1000
      OR (hold."releasedByUserId" IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM "User" actor
        WHERE actor.id = hold."releasedByUserId" AND actor."tenantId" = hold."tenantId"
      ))
    ))
  );

INSERT INTO "AuditEvent" (
  id, "tenantId", action, resource, "resourceId", "userAgent", metadata, "occurredAt"
)
SELECT gen_random_uuid(), plan."tenantId",
  'receptionist.legalHold.legacy_reconciliation_required',
  'receptionistCallLegalHold', plan.id::text,
  'receptionist-pilot-gate-migration',
  jsonb_build_object(
    'migration', '20260802010000_receptionist_pilot_gate_hardening',
    'original', jsonb_build_object(
      'reason', plan.original_reason,
      'authority', plan.original_authority,
      'status', plan.original_status,
      'releasedAt', plan.original_released_at,
      'releasedByUserId', plan.original_released_by_user_id,
      'releaseReason', plan.original_release_reason,
      'updatedAt', plan.original_updated_at
    ),
    'issues', to_jsonb(plan.issues),
    'disposition', 'active_reconciliation_required',
    'authorityVerification', 'unverified',
    'originalValuesRetainedInReceipt', true
  ), statement_timestamp()
FROM receptionist_legacy_hold_reconciliation_plan plan
WHERE NOT EXISTS (
  SELECT 1 FROM "AuditEvent" prior
  WHERE prior."tenantId" = plan."tenantId"
    AND prior.action = 'receptionist.legalHold.legacy_reconciliation_required'
    AND prior.resource = 'receptionistCallLegalHold'
    AND prior."resourceId" = plan.id::text
);

INSERT INTO "StaffTask" (
  id, "tenantId", title, priority, status, metadata, "createdAt", "updatedAt"
)
SELECT gen_random_uuid(), plan."tenantId",
  'Reconcile legacy AI Receptionist legal hold', 'URGENT', 'OPEN',
  jsonb_build_object(
    'legalHoldId', plan.id,
    'migration', '20260802010000_receptionist_pilot_gate_hardening',
    'reason', 'legacy_legal_hold_authority_unverified',
    'requiredAction', 'owner_admin_authority_reconciliation'
  ), statement_timestamp(), statement_timestamp()
FROM receptionist_legacy_hold_reconciliation_plan plan
WHERE NOT EXISTS (
  SELECT 1 FROM "StaffTask" task
  WHERE task."tenantId" = plan."tenantId"
    AND task.metadata->>'legalHoldId' = plan.id::text
    AND task.metadata->>'migration' = '20260802010000_receptionist_pilot_gate_hardening'
);

UPDATE "ReceptionistCallLegalHold" hold
SET reason = CASE
      WHEN length(btrim(hold.reason)) BETWEEN 10 AND 1000 THEN hold.reason
      ELSE 'Legacy preservation basis pending authorized reconciliation.'
    END,
    authority = CASE
      WHEN length(btrim(hold.authority)) BETWEEN 3 AND 200 THEN hold.authority
      ELSE 'UNVERIFIED_LEGACY_AUTHORITY'
    END,
    status = 'ACTIVE',
    "releasedAt" = NULL,
    "releasedByUserId" = NULL,
    "releaseReason" = NULL,
    "reconciliationRequired" = true,
    "updatedAt" = statement_timestamp()
FROM receptionist_legacy_hold_reconciliation_plan plan
WHERE hold.id = plan.id;

ALTER TABLE "ReceptionistCallLegalHold"
  ALTER COLUMN "policyVersion" DROP DEFAULT;

DO $migration$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = '"ReceptionistCallLegalHold"'::regclass AND conname = 'ReceptionistCallLegalHold_policy_version_check') THEN
    ALTER TABLE "ReceptionistCallLegalHold" ADD CONSTRAINT "ReceptionistCallLegalHold_policy_version_check"
      CHECK (length(btrim("policyVersion")) BETWEEN 1 AND 100);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = '"ReceptionistCallLegalHold"'::regclass AND conname = 'ReceptionistCallLegalHold_reason_check') THEN
    ALTER TABLE "ReceptionistCallLegalHold" ADD CONSTRAINT "ReceptionistCallLegalHold_reason_check"
      CHECK (length(btrim(reason)) BETWEEN 10 AND 1000);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = '"ReceptionistCallLegalHold"'::regclass AND conname = 'ReceptionistCallLegalHold_authority_check') THEN
    ALTER TABLE "ReceptionistCallLegalHold" ADD CONSTRAINT "ReceptionistCallLegalHold_authority_check"
      CHECK (length(btrim(authority)) BETWEEN 3 AND 200);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = '"ReceptionistCallLegalHold"'::regclass AND conname = 'ReceptionistCallLegalHold_release_state_check') THEN
    ALTER TABLE "ReceptionistCallLegalHold" ADD CONSTRAINT "ReceptionistCallLegalHold_release_state_check"
      CHECK (
        (status = 'ACTIVE' AND "releasedAt" IS NULL AND "releasedByUserId" IS NULL AND "releaseReason" IS NULL)
        OR
        (status = 'RELEASED' AND "reconciliationRequired" = false AND "releasedAt" IS NOT NULL
         AND ("releasedByUserId" IS NOT NULL OR "policyVersion" = 'legacy-v1')
         AND length(btrim("releaseReason")) BETWEEN 10 AND 1000)
      );
  END IF;
END
$migration$;

CREATE UNIQUE INDEX IF NOT EXISTS "ReceptionistCallLegalHold_active_typed_scope_key"
  ON "ReceptionistCallLegalHold" ("tenantId", "callLogId", scope)
  WHERE status = 'ACTIVE' AND scope IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS "ReceptionistCallLegalHold_active_all_scope_key"
  ON "ReceptionistCallLegalHold" ("tenantId", "callLogId")
  WHERE status = 'ACTIVE' AND scope IS NULL;
