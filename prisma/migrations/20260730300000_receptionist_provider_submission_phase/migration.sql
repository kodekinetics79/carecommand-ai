SET lock_timeout = '5s';
SET statement_timeout = '30s';

-- New writers explicitly opt into the two-phase dispatch protocol. Existing
-- v1 rows remain false and therefore fail closed as acceptance-ambiguous.
ALTER TABLE "ReceptionistOutboundProviderIntent"
  ADD COLUMN "preSubmissionCancellable" BOOLEAN NOT NULL DEFAULT false;

ALTER TABLE "ReceptionistOutboundProviderIntent"
  ADD CONSTRAINT "ReceptionistOutboundProviderIntent_id_tenant_call_key"
  UNIQUE (id,"tenantId","callLogId");

CREATE TABLE "ReceptionistOutboundProviderSubmission" (
  "intentId" UUID PRIMARY KEY,
  "tenantId" UUID NOT NULL,
  "callLogId" UUID NOT NULL,
  "startedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "ReceptionistOutboundProviderSubmission_intent_scope_fkey"
    FOREIGN KEY ("intentId","tenantId","callLogId")
    REFERENCES "ReceptionistOutboundProviderIntent"(id,"tenantId","callLogId") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "ReceptionistOutboundProviderSubmission_tenantId_fkey"
    FOREIGN KEY ("tenantId") REFERENCES "Tenant"(id) ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "ReceptionistOutboundProviderSubmission_tenantId_callLogId_fkey"
    FOREIGN KEY ("tenantId","callLogId") REFERENCES "ReceptionistCallLog"("tenantId",id) ON DELETE RESTRICT ON UPDATE CASCADE
);
ALTER TABLE "ReceptionistOutboundProviderSubmission"
  ADD CONSTRAINT "ReceptionistOutboundProviderSubmission_intent_scope_key"
  UNIQUE ("intentId","tenantId","callLogId");
CREATE INDEX "ReceptionistOutboundProviderSubmission_tenant_call_idx"
  ON "ReceptionistOutboundProviderSubmission"("tenantId","callLogId");
ALTER TABLE "ReceptionistOutboundProviderSubmission" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "ReceptionistOutboundProviderSubmission" FORCE ROW LEVEL SECURITY;

-- The runtime cannot mutate append-only intent evidence. This narrowly scoped
-- SECURITY DEFINER operation commits the provider-I/O phase marker while the
-- tenant dispatch lock is held and only for an exact current v2-style intent.
CREATE OR REPLACE FUNCTION app_mark_receptionist_provider_submission_started(p_intent_id uuid)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public
SET row_security = off
AS $fn$
DECLARE
  tenant_id uuid;
  call_id uuid;
BEGIN
  SELECT i."tenantId",i."callLogId" INTO tenant_id,call_id
  FROM public."ReceptionistOutboundProviderIntent" i
  WHERE i.id=p_intent_id AND i."preSubmissionCancellable"
    AND public.app_rls_tenant_allowed(i."tenantId");
  IF tenant_id IS NULL THEN RETURN false; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('receptionist-outbound-dispatch:'||tenant_id::text,0));
  -- Recheck after acquiring the same lock as emergency stop.
  IF NOT EXISTS (
    SELECT 1 FROM public."ReceptionistCallLog" c
    JOIN public."ReceptionistOutboundCampaign" campaign
      ON campaign."tenantId"=c."tenantId" AND campaign.id=c."outboundCampaignId"
    LEFT JOIN public."TenantAiUsage" usage ON usage."tenantId"=c."tenantId"
    WHERE c."tenantId"=tenant_id AND c.id=call_id AND c.outcome='IN_PROGRESS'
      AND c."endedAt" IS NULL AND c."retellCallId" IS NULL
      AND c."providerReconciliationStatus"='NONE' AND campaign.status='RUNNING'
      AND COALESCE(usage."killSwitch",false)=false
  ) THEN RETURN false; END IF;
  INSERT INTO public."ReceptionistOutboundProviderSubmission"("intentId","tenantId","callLogId")
  VALUES (p_intent_id,tenant_id,call_id) ON CONFLICT ("intentId") DO NOTHING;
  RETURN true;
END
$fn$;
REVOKE ALL ON FUNCTION app_mark_receptionist_provider_submission_started(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_mark_receptionist_provider_submission_started(uuid) TO app_rls;
REVOKE ALL ON TABLE "ReceptionistOutboundProviderSubmission" FROM PUBLIC, app_rls;

CREATE OR REPLACE FUNCTION app_receptionist_provider_submission_markers(p_intent_id uuid DEFAULT NULL)
RETURNS TABLE(intent_id uuid, started_at timestamp(3))
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, public
SET row_security = off
AS $markers$
  SELECT s."intentId",s."startedAt"
  FROM public."ReceptionistOutboundProviderSubmission" s
  WHERE public.app_rls_tenant_allowed(s."tenantId")
    AND (p_intent_id IS NULL OR s."intentId"=p_intent_id)
$markers$;
REVOKE ALL ON FUNCTION app_receptionist_provider_submission_markers(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_receptionist_provider_submission_markers(uuid) TO app_rls;

-- Definitive provider rejection may clear an already-claimed REQUIRED fence,
-- but generic app_rls UPDATE is not trusted provenance. This function accepts
-- no evidence JSON, verifies the exact composite-bound submission marker, and
-- writes the fixed evidence shape while holding the canonical dispatch lock.
CREATE OR REPLACE FUNCTION app_resolve_receptionist_provider_submission_rejected(
  p_call_id uuid,
  p_intent_id uuid,
  p_nonce text,
  p_error_code text
)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public
SET row_security = off
AS $rejected$
DECLARE
  tenant_id uuid;
  reconciled_at timestamptz := clock_timestamp();
  changed integer;
BEGIN
  IF p_nonce IS NULL OR length(p_nonce) < 16 OR length(p_nonce) > 200
     OR p_error_code IS NULL OR length(p_error_code) < 1 OR length(p_error_code) > 200 THEN
    RETURN false;
  END IF;
  SELECT i."tenantId" INTO tenant_id
  FROM public."ReceptionistOutboundProviderIntent" i
  JOIN public."ReceptionistOutboundProviderSubmission" s
    ON s."intentId"=i.id AND s."tenantId"=i."tenantId" AND s."callLogId"=i."callLogId"
  WHERE i.id=p_intent_id AND i."callLogId"=p_call_id
    AND i."preSubmissionCancellable"
    AND encode(sha256(convert_to(p_nonce,'UTF8')),'hex')=i."correlationNonceHash"
    AND public.app_rls_tenant_allowed(i."tenantId");
  IF tenant_id IS NULL THEN RETURN false; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('receptionist-outbound-dispatch:'||tenant_id::text,0));
  UPDATE public."ReceptionistCallLog" c
  SET outcome=CASE WHEN c.outcome='IN_PROGRESS' THEN 'FAILED'::"ReceptionistCallOutcome" ELSE c.outcome END,
      "endedAt"=COALESCE(c."endedAt",reconciled_at),
      "providerReconciliationStatus"='RESOLVED', "providerReconciledAt"=reconciled_at,
      "providerReconciliationEvidence"=jsonb_build_object(
        'source','provider_submission_rejected',
        'providerIntentId',p_intent_id,
        'providerStatus','rejected',
        'errorCode',p_error_code,
        'observedAt',reconciled_at
      ),
      "updatedAt"=reconciled_at
  WHERE c.id=p_call_id AND c."tenantId"=tenant_id
    AND c."providerReconciliationStatus"='REQUIRED'
    AND c."retellCallId" IS NULL
    AND EXISTS (
      SELECT 1 FROM public."ReceptionistOutboundProviderIntent" i
      JOIN public."ReceptionistOutboundProviderSubmission" s
        ON s."intentId"=i.id AND s."tenantId"=i."tenantId" AND s."callLogId"=i."callLogId"
      WHERE i.id=p_intent_id AND i."tenantId"=tenant_id AND i."callLogId"=c.id
        AND i."preSubmissionCancellable"
        AND encode(sha256(convert_to(p_nonce,'UTF8')),'hex')=i."correlationNonceHash"
    );
  GET DIAGNOSTICS changed = ROW_COUNT;
  RETURN changed=1;
END
$rejected$;
REVOKE ALL ON FUNCTION app_resolve_receptionist_provider_submission_rejected(uuid,uuid,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_resolve_receptionist_provider_submission_rejected(uuid,uuid,text,text) TO app_rls;

-- Replace the reconciliation guard with NULL-total predicates. SQL NOT IN and
-- <> return UNKNOWN for absent JSON keys; every required field must therefore
-- be rejected explicitly when missing or JSON null.
CREATE OR REPLACE FUNCTION app_guard_receptionist_provider_reconciliation()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $guard$
DECLARE
  evidence jsonb := NEW."providerReconciliationEvidence";
  evidence_source text;
  intent_id text;
  evidence_time timestamptz;
  expected_intent uuid;
  rejection_marker_bound boolean := false;
  provider_status text;
  provider_call_id text;
  evidence_time_text text;
BEGIN
  IF OLD."providerReconciliationStatus"='RESOLVED' AND (
    NEW."providerReconciliationStatus" IS DISTINCT FROM OLD."providerReconciliationStatus"
    OR NEW."providerReconciliationRequiredAt" IS DISTINCT FROM OLD."providerReconciliationRequiredAt"
    OR NEW."providerReconciledAt" IS DISTINCT FROM OLD."providerReconciledAt"
    OR NEW."providerReconciliationEvidence" IS DISTINCT FROM OLD."providerReconciliationEvidence"
  ) THEN RAISE EXCEPTION 'resolved provider reconciliation evidence is immutable'; END IF;

  IF NEW."providerReconciliationStatus"='RESOLVED'
     AND OLD."providerReconciliationStatus"<>'RESOLVED' THEN
    IF OLD."providerReconciliationStatus"<>'REQUIRED' THEN
      RAISE EXCEPTION 'provider reconciliation must be REQUIRED before resolution';
    END IF;
    IF evidence IS NULL OR jsonb_typeof(evidence) IS DISTINCT FROM 'object' THEN
      RAISE EXCEPTION 'provider reconciliation evidence must be an object';
    END IF;
    evidence_source := evidence->>'source';
    provider_call_id := evidence->>'providerCallId';
    provider_status := evidence->>'providerStatus';
    IF evidence_source IS NULL
       OR evidence_source NOT IN ('retell_api_attestation','signed_retell_terminal_webhook','provider_stop_confirmation','provider_submission_rejected') THEN
      RAISE EXCEPTION 'provider reconciliation evidence source is not trusted';
    END IF;
    IF evidence_source<>'provider_submission_rejected'
       AND (provider_call_id IS NULL OR NEW."retellCallId" IS NULL
         OR provider_call_id IS DISTINCT FROM NEW."retellCallId") THEN
      RAISE EXCEPTION 'provider reconciliation evidence is not bound to the provider call';
    END IF;
    IF NEW."providerReconciledAt" IS NULL OR NEW."providerReconciliationRequiredAt" IS NULL
       OR NEW."providerReconciledAt" < NEW."providerReconciliationRequiredAt" THEN
      RAISE EXCEPTION 'provider reconciliation timestamps are invalid';
    END IF;
    SELECT i.id INTO expected_intent FROM public."ReceptionistOutboundProviderIntent" i
    WHERE i."tenantId"=NEW."tenantId" AND i."callLogId"=NEW.id;
    intent_id := evidence->>'providerIntentId';
    IF evidence_source='provider_submission_rejected' THEN
      IF NEW."retellCallId" IS NOT NULL OR expected_intent IS NULL OR intent_id IS NULL
         OR intent_id::uuid IS DISTINCT FROM expected_intent THEN
        RAISE EXCEPTION 'provider rejection evidence is not bound to the provider intent';
      END IF;
      -- Reject generic runtime DML before touching the function-only marker
      -- table. The narrowly scoped SECURITY DEFINER resolver executes this
      -- trigger as the migration owner and is the only application path that
      -- can proceed to the independently verified marker lookup.
      IF current_user='app_rls' THEN
        RAISE EXCEPTION 'provider rejection evidence requires trusted marked-submission resolution';
      END IF;
      SELECT EXISTS (
        SELECT 1 FROM public."ReceptionistOutboundProviderIntent" i
        JOIN public."ReceptionistOutboundProviderSubmission" s
          ON s."intentId"=i.id AND s."tenantId"=i."tenantId" AND s."callLogId"=i."callLogId"
        WHERE i.id=expected_intent AND i."tenantId"=NEW."tenantId" AND i."callLogId"=NEW.id
          AND i."preSubmissionCancellable"
      ) INTO rejection_marker_bound;
      IF NOT rejection_marker_bound THEN
        RAISE EXCEPTION 'provider rejection evidence requires trusted marked-submission resolution';
      END IF;
      IF provider_status IS NULL OR provider_status<>'rejected' THEN
        RAISE EXCEPTION 'provider rejection evidence is not definitive';
      END IF;
      evidence_time_text := evidence->>'observedAt';
    ELSIF evidence_source IN ('retell_api_attestation','signed_retell_terminal_webhook') THEN
      IF expected_intent IS NULL OR intent_id IS NULL OR intent_id::uuid IS DISTINCT FROM expected_intent THEN
        RAISE EXCEPTION 'provider reconciliation evidence is not bound to the provider intent';
      END IF;
      IF provider_status IS NULL OR provider_status NOT IN ('ended','error','not_connected') THEN
        RAISE EXCEPTION 'provider reconciliation evidence is not terminal';
      END IF;
      evidence_time_text := evidence->>'attestedAt';
    ELSE
      IF provider_status IS NULL OR provider_status<>'manual_stopped' THEN
        RAISE EXCEPTION 'provider stop evidence is not terminal';
      END IF;
      IF expected_intent IS NOT NULL
         AND (intent_id IS NULL OR intent_id::uuid IS DISTINCT FROM expected_intent) THEN
        RAISE EXCEPTION 'provider stop evidence is not bound to the provider intent';
      END IF;
      evidence_time_text := evidence->>'observedAt';
    END IF;
    IF evidence_time_text IS NULL THEN
      RAISE EXCEPTION 'provider reconciliation evidence timestamp is invalid';
    END IF;
    evidence_time := evidence_time_text::timestamptz;
    IF evidence_time IS NULL
       OR abs(extract(epoch FROM (evidence_time - NEW."providerReconciledAt"))) > 300 THEN
      RAISE EXCEPTION 'provider reconciliation evidence timestamp is invalid';
    END IF;
  END IF;
  IF OLD."providerReconciliationStatus"='REQUIRED' AND NEW."providerReconciliationStatus"='NONE' THEN
    RAISE EXCEPTION 'required provider reconciliation cannot be cleared without attestation';
  END IF;
  IF OLD."providerReconciliationRequiredAt" IS NOT NULL
     AND NEW."providerReconciliationRequiredAt" IS DISTINCT FROM OLD."providerReconciliationRequiredAt" THEN
    RAISE EXCEPTION 'provider reconciliation requirement timestamp is immutable';
  END IF;
  IF OLD."providerReconciledAt" IS NOT NULL AND (
    NEW."providerReconciledAt" IS DISTINCT FROM OLD."providerReconciledAt"
    OR NEW."providerReconciliationEvidence" IS DISTINCT FROM OLD."providerReconciliationEvidence"
  ) THEN RAISE EXCEPTION 'provider reconciliation attestation is immutable'; END IF;
  RETURN NEW;
EXCEPTION WHEN invalid_text_representation OR invalid_datetime_format THEN
  RAISE EXCEPTION 'provider reconciliation evidence has invalid binding fields';
END
$guard$;
REVOKE ALL ON FUNCTION app_guard_receptionist_provider_reconciliation() FROM PUBLIC;

RESET statement_timeout;
RESET lock_timeout;
