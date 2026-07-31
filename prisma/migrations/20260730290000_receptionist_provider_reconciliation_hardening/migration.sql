SET lock_timeout = '5s';
SET statement_timeout = '30s';
BEGIN;

-- Correct only rows for which the target already carries explicit ordinary
-- terminal evidence. Migration 28000 classified every intent-backed ESCALATED
-- call as provider uncertainty, even though ESCALATED is also the normal human
-- handoff outcome. Never clear rows whose target says reconciliation is needed.
LOCK TABLE "ReceptionistCallLog" IN ACCESS EXCLUSIVE MODE;
ALTER TABLE "ReceptionistCallLog" DISABLE TRIGGER "ReceptionistCallLog_provider_reconciliation_guard";
UPDATE "ReceptionistCallLog" c
SET "providerReconciliationStatus" = 'NONE',
    "providerReconciliationRequiredAt" = NULL,
    "providerReconciledAt" = NULL,
    "providerReconciliationEvidence" = NULL
WHERE c."providerReconciliationStatus" = 'REQUIRED'
  AND c.outcome = 'ESCALATED'
  AND EXISTS (
    SELECT 1 FROM "ReceptionistOutboundProviderIntent" i
    WHERE i."tenantId"=c."tenantId" AND i."callLogId"=c.id
  )
  AND EXISTS (
    SELECT 1 FROM "ReceptionistCallTarget" t
    WHERE t."tenantId"=c."tenantId" AND t."lastCallLogId"=c.id
      AND t."lastOutcome" IS NOT NULL
      AND t."lastOutcome" <> 'RECONCILIATION_REQUIRED'
  );
ALTER TABLE "ReceptionistCallLog" ENABLE TRIGGER "ReceptionistCallLog_provider_reconciliation_guard";

-- Close the pre-bind rolling-upgrade/crash window missed by the one-shot 28000
-- backfill. A committed v1 provider intent means provider submission may have
-- occurred; unlike a mere local reservation it requires durable quarantine.
WITH ambiguous AS (
  SELECT c.id, c."tenantId", c."outboundCampaignId", c."targetId"
  FROM "ReceptionistCallLog" c
  JOIN "ReceptionistOutboundProviderIntent" i
    ON i."tenantId"=c."tenantId" AND i."callLogId"=c.id AND i."boundaryVersion"=1
  WHERE c."providerReconciliationStatus"='NONE'
    AND c.outcome='IN_PROGRESS' AND c."endedAt" IS NULL AND c."retellCallId" IS NULL
), quarantined AS (
  UPDATE "ReceptionistCallLog" c
  SET outcome='ESCALATED', "endedAt"=statement_timestamp(),
      "providerReconciliationStatus"='REQUIRED',
      "providerReconciliationRequiredAt"=statement_timestamp()
  FROM ambiguous a WHERE c.id=a.id
  RETURNING c.id,c."tenantId",c."outboundCampaignId",c."targetId"
)
UPDATE "ReceptionistCallTarget" t
SET status='FAILED', "lastOutcome"='RECONCILIATION_REQUIRED', "lastCallLogId"=q.id
FROM quarantined q
WHERE t.id=q."targetId" AND t."tenantId"=q."tenantId"
  AND t."campaignId"=q."outboundCampaignId" AND t.status='CALLING';

-- The runtime needs a minimal, RLS-independent collision oracle because the
-- provider id is globally unique. It returns opaque ids only and deliberately
-- includes inactive tenants, whose rows still participate in the unique index.
CREATE OR REPLACE FUNCTION app_receptionist_provider_call_owner(provider_call_id text)
RETURNS TABLE(tenant_id uuid, resource_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, public
SET row_security = off
AS $owner$
  SELECT c."tenantId",c.id
  FROM public."ReceptionistCallLog" c
  WHERE provider_call_id IS NOT NULL
    AND length(provider_call_id) BETWEEN 3 AND 255
    AND c."retellCallId"=provider_call_id
  LIMIT 1
$owner$;
REVOKE ALL ON FUNCTION app_receptionist_provider_call_owner(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_receptionist_provider_call_owner(text) TO app_rls;

-- Database-authoritative resolution state machine. Application-role UPDATE is
-- retained for normal call lifecycle writes, but no raw caller may invent a
-- resolution without exact source, call, intent, terminal state and timestamp
-- binding. Resolved evidence remains immutable.
CREATE OR REPLACE FUNCTION app_guard_receptionist_provider_reconciliation()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $fn$
DECLARE
  evidence jsonb := NEW."providerReconciliationEvidence";
  evidence_source text;
  intent_id text;
  evidence_time timestamptz;
  expected_intent uuid;
BEGIN
  IF OLD."providerReconciliationStatus" = 'RESOLVED' AND (
    NEW."providerReconciliationStatus" IS DISTINCT FROM OLD."providerReconciliationStatus"
    OR NEW."providerReconciliationRequiredAt" IS DISTINCT FROM OLD."providerReconciliationRequiredAt"
    OR NEW."providerReconciledAt" IS DISTINCT FROM OLD."providerReconciledAt"
    OR NEW."providerReconciliationEvidence" IS DISTINCT FROM OLD."providerReconciliationEvidence"
  ) THEN
    RAISE EXCEPTION 'resolved provider reconciliation evidence is immutable';
  END IF;

  IF NEW."providerReconciliationStatus"='RESOLVED'
     AND OLD."providerReconciliationStatus"<>'RESOLVED' THEN
    IF OLD."providerReconciliationStatus"<>'REQUIRED' THEN
      RAISE EXCEPTION 'provider reconciliation must be REQUIRED before resolution';
    END IF;
    IF jsonb_typeof(evidence)<>'object' THEN
      RAISE EXCEPTION 'provider reconciliation evidence must be an object';
    END IF;
    evidence_source := evidence->>'source';
    IF evidence_source NOT IN ('retell_api_attestation','signed_retell_terminal_webhook','provider_stop_confirmation') THEN
      RAISE EXCEPTION 'provider reconciliation evidence source is not trusted';
    END IF;
    IF NEW."retellCallId" IS NULL
       OR evidence->>'providerCallId' IS DISTINCT FROM NEW."retellCallId" THEN
      RAISE EXCEPTION 'provider reconciliation evidence is not bound to the provider call';
    END IF;
    IF NEW."providerReconciledAt" IS NULL
       OR NEW."providerReconciliationRequiredAt" IS NULL
       OR NEW."providerReconciledAt" < NEW."providerReconciliationRequiredAt" THEN
      RAISE EXCEPTION 'provider reconciliation timestamps are invalid';
    END IF;

    SELECT i.id INTO expected_intent
    FROM public."ReceptionistOutboundProviderIntent" i
    WHERE i."tenantId"=NEW."tenantId" AND i."callLogId"=NEW.id;
    intent_id := evidence->>'providerIntentId';
    IF evidence_source IN ('retell_api_attestation','signed_retell_terminal_webhook') THEN
      IF expected_intent IS NULL OR intent_id IS NULL OR intent_id::uuid IS DISTINCT FROM expected_intent THEN
        RAISE EXCEPTION 'provider reconciliation evidence is not bound to the provider intent';
      END IF;
      IF evidence->>'providerStatus' NOT IN ('ended','error','not_connected') THEN
        RAISE EXCEPTION 'provider reconciliation evidence is not terminal';
      END IF;
      evidence_time := (evidence->>'attestedAt')::timestamptz;
    ELSE
      IF evidence->>'providerStatus'<>'manual_stopped' THEN
        RAISE EXCEPTION 'provider stop evidence is not terminal';
      END IF;
      IF expected_intent IS NOT NULL
         AND (intent_id IS NULL OR intent_id::uuid IS DISTINCT FROM expected_intent) THEN
        RAISE EXCEPTION 'provider stop evidence is not bound to the provider intent';
      END IF;
      evidence_time := (evidence->>'observedAt')::timestamptz;
    END IF;
    IF evidence_time IS NULL
       OR abs(extract(epoch FROM (evidence_time - NEW."providerReconciledAt"))) > 300 THEN
      RAISE EXCEPTION 'provider reconciliation evidence timestamp is invalid';
    END IF;
  END IF;

  IF OLD."providerReconciliationStatus"='REQUIRED'
     AND NEW."providerReconciliationStatus"='NONE' THEN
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
EXCEPTION
  WHEN invalid_text_representation OR invalid_datetime_format THEN
    RAISE EXCEPTION 'provider reconciliation evidence has invalid binding fields';
END
$fn$;
REVOKE ALL ON FUNCTION app_guard_receptionist_provider_reconciliation() FROM PUBLIC;

COMMIT;

RESET statement_timeout;
RESET lock_timeout;
