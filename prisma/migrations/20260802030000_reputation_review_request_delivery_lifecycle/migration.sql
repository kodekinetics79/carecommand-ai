-- Complete the governed reputation lifecycle. Review/case truth may change
-- only through owner functions that bind active persisted authority, consent,
-- suppression, optimistic concurrency and audit evidence in one transaction.

CREATE UNIQUE INDEX "ReviewRequest_tenantId_branchId_id_key"
  ON "ReviewRequest"("tenantId","branchId",id);

-- Legacy request states are not provider evidence. Preserve a bounded receipt
-- before canonicalization and fail closed for every delivery-looking claim.
INSERT INTO "ReputationLegacyIntegrityEvent"
  (id,"tenantId","resourceType","resourceId","issueCode","receiptVersion","evidenceHash")
SELECT gen_random_uuid(),r."tenantId",'ReviewRequest',r.id,'delivery_state_normalized',
  'reputation-integrity-v2',encode(sha256(convert_to(jsonb_build_object(
    'receiptVersion','reputation-integrity-v2','resourceType','ReviewRequest',
    'issueCode','delivery_state_normalized','tenantId',r."tenantId"::text,
    'id',r.id::text,'branchId',r."branchId"::text,'patientId',r."patientId"::text,
    'status',r.status,'sentAt',to_char(r."sentAt",'YYYY-MM-DD"T"HH24:MI:SS.MS'),
    'respondedAt',to_char(r."respondedAt",'YYYY-MM-DD"T"HH24:MI:SS.MS'),
    'ratingReceived',r."ratingReceived",'updatedAt',to_char(r."updatedAt",'YYYY-MM-DD"T"HH24:MI:SS.MS')
  )::text,'UTF8')),'hex')
FROM "ReviewRequest" r
WHERE upper(btrim(r.status)) <> 'PENDING'
   OR r."sentAt" IS NOT NULL OR r."respondedAt" IS NOT NULL OR r."ratingReceived" IS NOT NULL
ON CONFLICT ("resourceType","resourceId","issueCode") DO NOTHING;

UPDATE "ReviewRequest" SET
  status=CASE WHEN upper(btrim(status))='PENDING' AND "sentAt" IS NULL
    AND "respondedAt" IS NULL AND "ratingReceived" IS NULL
    THEN 'PENDING' ELSE 'FAILED' END,
  "sentAt"=NULL,"respondedAt"=NULL,"ratingReceived"=NULL;

ALTER TABLE "ReviewRequest" ADD CONSTRAINT "ReviewRequest_delivery_state_check" CHECK (
  (status='PENDING' AND "sentAt" IS NULL AND "respondedAt" IS NULL AND "ratingReceived" IS NULL)
  OR (status='QUEUED' AND "sentAt" IS NULL AND "respondedAt" IS NULL AND "ratingReceived" IS NULL)
  OR (status='SUBMITTED' AND "sentAt" IS NOT NULL AND "respondedAt" IS NULL AND "ratingReceived" IS NULL)
  OR (status='DELIVERED' AND "sentAt" IS NOT NULL AND "respondedAt" IS NULL AND "ratingReceived" IS NULL)
  OR (status='FAILED' AND "respondedAt" IS NULL AND "ratingReceived" IS NULL)
  OR (status='DLQ' AND "respondedAt" IS NULL AND "ratingReceived" IS NULL)
  OR (status='SUPPRESSED' AND "sentAt" IS NULL AND "respondedAt" IS NULL AND "ratingReceived" IS NULL)
);

CREATE TABLE "ReviewRequestDeliveryIntent" (
  id uuid PRIMARY KEY,
  "tenantId" uuid NOT NULL,
  "branchId" uuid NOT NULL,
  "reviewRequestId" uuid NOT NULL,
  "patientId" uuid NOT NULL,
  channel text NOT NULL,
  purpose text NOT NULL DEFAULT 'REPUTATION_REVIEW_REQUEST',
  provider text NOT NULL,
  "idempotencyKey" text NOT NULL,
  "destinationHash" text NOT NULL,
  "contentHash" text NOT NULL,
  state text NOT NULL DEFAULT 'QUEUED',
  "attemptCount" integer NOT NULL DEFAULT 0,
  "maxAttempts" integer NOT NULL DEFAULT 3,
  "nextAttemptAt" timestamp(3) NOT NULL DEFAULT clock_timestamp(),
  "providerMessageId" text,
  "lastFailureCode" text,
  "claimedAt" timestamp(3),
  "submittedAt" timestamp(3),
  "completedAt" timestamp(3),
  "deadLetteredAt" timestamp(3),
  "createdAt" timestamp(3) NOT NULL DEFAULT clock_timestamp(),
  "updatedAt" timestamp(3) NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT "ReviewRequestDeliveryIntent_binding_check" CHECK (
    purpose='REPUTATION_REVIEW_REQUEST'
    AND channel IN ('sms','email') AND provider IN ('twilio','email_http','dev_mock')
    AND "idempotencyKey" ~ '^[0-9a-f]{64}$'
    AND "destinationHash" ~ '^[0-9a-f]{64}$' AND "contentHash" ~ '^[0-9a-f]{64}$'
    AND "attemptCount" BETWEEN 0 AND "maxAttempts" AND "maxAttempts" BETWEEN 1 AND 5
    AND state IN ('QUEUED','CLAIMED','SUBMITTED','RETRY_PENDING','DELIVERED','FAILED','DLQ','SUPPRESSED')
    AND ("providerMessageId" IS NULL OR length("providerMessageId") BETWEEN 3 AND 200)
    AND ("lastFailureCode" IS NULL OR "lastFailureCode" IN
      ('SUPPRESSED','PROVIDER_REJECTED','AMBIGUOUS_PROVIDER_OUTCOME','PROVIDER_DELIVERY_FAILED','INVALID_DESTINATION','PROVIDER_NOT_CONFIGURED','AUTHORIZATION_BINDING_INVALID'))
  ),
  CONSTRAINT "ReviewRequestDeliveryIntent_tenant_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"(id) ON DELETE RESTRICT,
  CONSTRAINT "ReviewRequestDeliveryIntent_branch_fkey" FOREIGN KEY ("tenantId","branchId") REFERENCES "Branch"("tenantId",id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT "ReviewRequestDeliveryIntent_request_fkey" FOREIGN KEY ("tenantId","branchId","reviewRequestId") REFERENCES "ReviewRequest"("tenantId","branchId",id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT "ReviewRequestDeliveryIntent_patient_fkey" FOREIGN KEY ("tenantId","branchId","patientId") REFERENCES "Patient"("tenantId","branchId",id) ON DELETE RESTRICT ON UPDATE RESTRICT
);
CREATE UNIQUE INDEX "ReviewRequestDeliveryIntent_tenantId_id_key" ON "ReviewRequestDeliveryIntent"("tenantId",id);
CREATE UNIQUE INDEX "ReviewRequestDeliveryIntent_tenant_branch_id_key" ON "ReviewRequestDeliveryIntent"("tenantId","branchId",id);
CREATE UNIQUE INDEX "ReviewRequestDeliveryIntent_reviewRequestId_key" ON "ReviewRequestDeliveryIntent"("reviewRequestId");
CREATE UNIQUE INDEX "ReviewRequestDeliveryIntent_tenant_branch_request_key" ON "ReviewRequestDeliveryIntent"("tenantId","branchId","reviewRequestId");
CREATE UNIQUE INDEX "ReviewRequestDeliveryIntent_tenant_idempotency_key" ON "ReviewRequestDeliveryIntent"("tenantId","idempotencyKey");
CREATE INDEX "ReviewRequestDeliveryIntent_due_idx" ON "ReviewRequestDeliveryIntent"("tenantId",state,"nextAttemptAt");

ALTER TABLE "CampaignProviderIntent" ADD COLUMN "reviewRequestDeliveryIntentId" uuid;
ALTER TABLE "CampaignProviderIntent" ADD COLUMN "attemptNumber" integer;
ALTER TABLE "CampaignProviderIntent" ADD CONSTRAINT "CampaignProviderIntent_review_request_intent_fkey"
  FOREIGN KEY ("tenantId","reviewRequestDeliveryIntentId")
  REFERENCES "ReviewRequestDeliveryIntent"("tenantId",id) ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "CampaignProviderIntent" ADD CONSTRAINT "CampaignProviderIntent_review_parent_check" CHECK (
  (purpose='reputation_review_request' AND "reviewRequestDeliveryIntentId" IS NOT NULL AND "attemptNumber" IS NOT NULL
    AND "attemptNumber" BETWEEN 1 AND 5 AND "campaignDeliveryId" IS NULL)
  OR (purpose<>'reputation_review_request' AND "reviewRequestDeliveryIntentId" IS NULL AND "attemptNumber" IS NULL)
);
CREATE INDEX "CampaignProviderIntent_reviewRequestDeliveryIntentId_idx"
  ON "CampaignProviderIntent"("reviewRequestDeliveryIntentId");
CREATE UNIQUE INDEX "CampaignProviderIntent_review_attempt_key"
  ON "CampaignProviderIntent"("reviewRequestDeliveryIntentId","attemptNumber");
CREATE UNIQUE INDEX "CampaignProviderIntent_review_provider_message_key"
  ON "CampaignProviderIntent"(provider,"providerMessageId")
  WHERE purpose='reputation_review_request' AND "providerMessageId" IS NOT NULL;

CREATE TABLE "ReviewRequestDeliveryCallbackEvent" (
  id uuid PRIMARY KEY,
  "tenantId" uuid NOT NULL,
  "branchId" uuid NOT NULL,
  "intentId" uuid NOT NULL,
  provider text NOT NULL,
  "providerAccountId" text NOT NULL,
  "providerEventId" text NOT NULL,
  "providerMessageId" text NOT NULL,
  "payloadHash" text NOT NULL,
  "statusCode" text NOT NULL,
  "receivedAt" timestamp(3) NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT "ReviewRequestDeliveryCallbackEvent_bounded_check" CHECK (
    length(provider) BETWEEN 3 AND 40
    AND length("providerAccountId") BETWEEN 3 AND 160
    AND length("providerEventId") BETWEEN 3 AND 200
    AND length("providerMessageId") BETWEEN 3 AND 200
    AND "payloadHash" ~ '^[0-9a-f]{64}$'
    AND "statusCode" IN ('accepted','sent','delivered','failed','undelivered','bounced')
  ),
  CONSTRAINT "ReviewRequestDeliveryCallbackEvent_tenant_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"(id) ON DELETE RESTRICT,
  CONSTRAINT "ReviewRequestDeliveryCallbackEvent_branch_fkey" FOREIGN KEY ("tenantId","branchId") REFERENCES "Branch"("tenantId",id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT "ReviewRequestDeliveryCallbackEvent_intent_fkey" FOREIGN KEY ("tenantId","branchId","intentId") REFERENCES "ReviewRequestDeliveryIntent"("tenantId","branchId",id) ON DELETE RESTRICT ON UPDATE RESTRICT
);
CREATE UNIQUE INDEX "ReviewRequestDeliveryCallbackEvent_provider_event_key"
  ON "ReviewRequestDeliveryCallbackEvent"(provider,"providerAccountId","providerEventId");
CREATE UNIQUE INDEX "ReviewRequestDeliveryCallbackEvent_tenantId_id_key"
  ON "ReviewRequestDeliveryCallbackEvent"("tenantId",id);
CREATE INDEX "ReviewRequestDeliveryCallbackEvent_intent_received_idx"
  ON "ReviewRequestDeliveryCallbackEvent"("tenantId","intentId","receivedAt" DESC);

CREATE OR REPLACE FUNCTION app_reputation_runtime_mutation_guard()
RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog,public AS $guard$
BEGIN
  IF TG_TABLE_NAME='ReviewRequestDeliveryCallbackEvent' AND TG_OP IN ('UPDATE','DELETE') THEN
    RAISE EXCEPTION 'Review-request callback evidence is function-only and immutable' USING ERRCODE='42501';
  END IF;
  IF current_user='app_rls' THEN
    RAISE EXCEPTION 'Reputation workflow mutation requires a governed primitive' USING ERRCODE='42501';
  END IF;
  RETURN CASE WHEN TG_OP='DELETE' THEN OLD ELSE NEW END;
END
$guard$;
CREATE TRIGGER "ReputationCase_function_only" BEFORE UPDATE OR DELETE ON "ReputationCase"
  FOR EACH ROW EXECUTE FUNCTION app_reputation_runtime_mutation_guard();
CREATE TRIGGER "ReviewRequest_function_only" BEFORE INSERT OR UPDATE OR DELETE ON "ReviewRequest"
  FOR EACH ROW EXECUTE FUNCTION app_reputation_runtime_mutation_guard();
CREATE TRIGGER "ReviewRequestDeliveryIntent_function_only" BEFORE UPDATE OR DELETE ON "ReviewRequestDeliveryIntent"
  FOR EACH ROW EXECUTE FUNCTION app_reputation_runtime_mutation_guard();
CREATE TRIGGER "ReviewRequestDeliveryCallbackEvent_immutable" BEFORE INSERT OR UPDATE OR DELETE ON "ReviewRequestDeliveryCallbackEvent"
  FOR EACH ROW EXECUTE FUNCTION app_reputation_runtime_mutation_guard();

CREATE FUNCTION app_review_request_provider_intent_guard()
RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog,public AS $guard$
DECLARE delivery public."ReviewRequestDeliveryIntent"%ROWTYPE;
BEGIN
  IF NEW.purpose<>'reputation_review_request' THEN RETURN NEW; END IF;
  IF current_user='app_rls' THEN
    RAISE EXCEPTION 'Review-request provider attempts require the worker primitive' USING ERRCODE='42501';
  END IF;
  IF TG_OP='UPDATE' AND ROW(OLD."reviewRequestDeliveryIntentId",OLD."attemptNumber")
      IS DISTINCT FROM ROW(NEW."reviewRequestDeliveryIntentId",NEW."attemptNumber") THEN
    RAISE EXCEPTION 'Review-request provider attempt parent is immutable' USING ERRCODE='42501';
  END IF;
  IF TG_OP='INSERT' THEN
    SELECT * INTO delivery FROM public."ReviewRequestDeliveryIntent"
      WHERE "tenantId"=NEW."tenantId" AND id=NEW."reviewRequestDeliveryIntentId";
    IF NOT FOUND OR delivery.state<>'CLAIMED' OR NEW."attemptNumber"<>delivery."attemptCount"
      OR ROW(delivery."patientId",delivery.channel,delivery.provider,delivery."destinationHash",delivery."contentHash")
        IS DISTINCT FROM ROW(NEW."patientId",NEW.channel,NEW.provider,NEW."destinationHash",NEW."contentHash")
      OR NEW."leadId" IS NOT NULL OR NEW."campaignDeliveryId" IS NOT NULL THEN
      RAISE EXCEPTION 'Review-request provider attempt does not match durable authorization' USING ERRCODE='23514';
    END IF;
  END IF;
  RETURN NEW;
END
$guard$;
CREATE TRIGGER "CampaignProviderIntent_review_request_guard"
  BEFORE INSERT OR UPDATE ON "CampaignProviderIntent"
  FOR EACH ROW EXECUTE FUNCTION app_review_request_provider_intent_guard();

CREATE FUNCTION app_create_review_request(
  p_tenant_id uuid,p_actor_user_id uuid,p_branch_id uuid,p_patient_id uuid,p_channel text,
  p_request_type text,p_message text,p_request_id text,p_ip_address text,p_user_agent text
) RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public SET row_security=off AS $fn$
DECLARE actor_branch uuid; request_id uuid:=gen_random_uuid(); mutation_time timestamp(3):=clock_timestamp();
BEGIN
  actor_branch:=app_reputation_authorized_branch(p_tenant_id,p_actor_user_id);
  IF actor_branch IS NOT NULL AND actor_branch<>p_branch_id THEN RAISE EXCEPTION 'Review-request branch is unauthorized' USING ERRCODE='42501'; END IF;
  IF p_channel NOT IN ('SMS','EMAIL') OR length(btrim(coalesce(p_request_type,''))) NOT BETWEEN 2 AND 80
    OR length(btrim(coalesce(p_message,''))) NOT BETWEEN 10 AND 1000
    OR length(coalesce(p_request_id,'')) NOT BETWEEN 1 AND 200 OR length(coalesce(p_ip_address,'')) NOT BETWEEN 1 AND 64
    OR (p_user_agent IS NOT NULL AND length(p_user_agent)>1024)
    OR NOT EXISTS(SELECT 1 FROM public."Patient" p WHERE p."tenantId"=p_tenant_id AND p."branchId"=p_branch_id
      AND p.id=p_patient_id AND p."deletedAt" IS NULL) THEN
    RAISE EXCEPTION 'Review-request creation input is invalid' USING ERRCODE='23514'; END IF;
  INSERT INTO public."ReviewRequest"(id,"tenantId","branchId","patientId",channel,"requestType",status,message,"createdAt","updatedAt")
    VALUES(request_id,p_tenant_id,p_branch_id,p_patient_id,p_channel::public."Channel",btrim(p_request_type),'PENDING',btrim(p_message),mutation_time,mutation_time);
  INSERT INTO public."AuditEvent"(id,"tenantId","actorUserId",action,resource,"resourceId","requestId","ipAddress","userAgent",metadata,"occurredAt")
    VALUES(gen_random_uuid(),p_tenant_id,p_actor_user_id,'reviewRequest.created','reviewRequest',request_id::text,p_request_id,p_ip_address,p_user_agent,
      jsonb_build_object('branchId',p_branch_id,'patientId',p_patient_id,'channel',p_channel,
        'messageHash',encode(sha256(convert_to(btrim(p_message),'UTF8')),'hex')),mutation_time);
  RETURN request_id;
END
$fn$;

CREATE FUNCTION app_transition_reputation_case(
  p_tenant_id uuid,p_actor_user_id uuid,p_case_id uuid,p_expected_updated_at timestamp(3),
  p_status text,p_reason text,p_request_id text,p_ip_address text,p_user_agent text
) RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER
SET search_path=pg_catalog,public SET row_security=off AS $fn$
DECLARE case_row public."ReputationCase"%ROWTYPE; actor_branch uuid; mutation_time timestamp(3):=clock_timestamp();
BEGIN
  actor_branch:=app_reputation_authorized_branch(p_tenant_id,p_actor_user_id);
  IF p_status NOT IN ('acknowledged','escalated','resolved')
     OR length(btrim(coalesce(p_reason,''))) NOT BETWEEN 3 AND 500
     OR length(coalesce(p_request_id,'')) NOT BETWEEN 1 AND 200
     OR length(coalesce(p_ip_address,'')) NOT BETWEEN 1 AND 64
     OR (p_user_agent IS NOT NULL AND length(p_user_agent)>1024) THEN
    RAISE EXCEPTION 'Reputation case transition input is invalid' USING ERRCODE='23514';
  END IF;
  SELECT * INTO case_row FROM public."ReputationCase" WHERE id=p_case_id AND "tenantId"=p_tenant_id FOR UPDATE;
  IF NOT FOUND THEN RETURN NULL; END IF;
  IF actor_branch IS NOT NULL AND case_row."branchId" IS DISTINCT FROM actor_branch THEN
    RAISE EXCEPTION 'Reputation case belongs to another branch' USING ERRCODE='42501';
  END IF;
  IF case_row."updatedAt" IS DISTINCT FROM p_expected_updated_at THEN RETURN NULL; END IF;
  IF NOT ((case_row."workflowStatus" IN ('new','open') AND p_status IN ('acknowledged','escalated','resolved'))
    OR (case_row."workflowStatus"='acknowledged' AND p_status IN ('escalated','resolved'))
    OR (case_row."workflowStatus"='escalated' AND p_status='resolved')) THEN RETURN NULL; END IF;
  UPDATE public."ReputationCase" SET "workflowStatus"=p_status,"updatedAt"=mutation_time WHERE id=p_case_id;
  INSERT INTO public."AuditEvent"(id,"tenantId","actorUserId",action,resource,"resourceId","requestId","ipAddress","userAgent",metadata,"occurredAt")
  VALUES(gen_random_uuid(),p_tenant_id,p_actor_user_id,'reputationCase.triaged','reputationCase',p_case_id::text,
    p_request_id,p_ip_address,p_user_agent,jsonb_build_object('previousStatus',case_row."workflowStatus",'status',p_status,
    'reasonHash',encode(sha256(convert_to(btrim(p_reason),'UTF8')),'hex')),mutation_time);
  RETURN p_case_id;
END
$fn$;

CREATE FUNCTION app_queue_review_request_delivery(
  p_tenant_id uuid,p_actor_user_id uuid,p_request_id uuid,p_expected_updated_at timestamp(3),
  p_provider text,p_idempotency_key text,p_destination_hash text,p_content_hash text,
  p_reason text,p_http_request_id text,p_ip_address text,p_user_agent text
) RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER
SET search_path=pg_catalog,public SET row_security=off AS $fn$
DECLARE request_row public."ReviewRequest"%ROWTYPE; patient_row public."Patient"%ROWTYPE;
  actor_branch uuid; existing public."ReviewRequestDeliveryIntent"%ROWTYPE; evidence public."CampaignConsentEvidenceEvent"%ROWTYPE;
  canonical_destination text; raw_destination_hash text; intent_id uuid:=gen_random_uuid(); mutation_time timestamp(3):=clock_timestamp();
BEGIN
  actor_branch:=app_reputation_authorized_branch(p_tenant_id,p_actor_user_id);
  IF p_idempotency_key !~ '^[0-9a-f]{64}$' OR p_destination_hash !~ '^[0-9a-f]{64}$'
     OR p_content_hash !~ '^[0-9a-f]{64}$' OR length(btrim(coalesce(p_reason,''))) NOT BETWEEN 3 AND 500 THEN
    RAISE EXCEPTION 'Review-request dispatch input is invalid' USING ERRCODE='23514';
  END IF;
  SELECT * INTO request_row FROM public."ReviewRequest" WHERE id=p_request_id AND "tenantId"=p_tenant_id FOR UPDATE;
  IF NOT FOUND OR request_row."patientId" IS NULL THEN RETURN NULL; END IF;
  IF actor_branch IS NOT NULL AND request_row."branchId" IS DISTINCT FROM actor_branch THEN
    RAISE EXCEPTION 'Review request belongs to another branch' USING ERRCODE='42501';
  END IF;
  SELECT * INTO patient_row FROM public."Patient" WHERE id=request_row."patientId" AND "tenantId"=p_tenant_id
    AND "branchId"=request_row."branchId" AND "deletedAt" IS NULL FOR SHARE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Review request patient is unavailable' USING ERRCODE='23503'; END IF;
  IF request_row.channel::text NOT IN ('SMS','EMAIL')
     OR (request_row.channel::text='SMS' AND p_provider NOT IN ('twilio','dev_mock'))
     OR (request_row.channel::text='EMAIL' AND p_provider NOT IN ('email_http','dev_mock')) THEN
    RAISE EXCEPTION 'Review-request channel/provider is unsupported' USING ERRCODE='23514';
  END IF;
  SELECT * INTO existing FROM public."ReviewRequestDeliveryIntent" WHERE "reviewRequestId"=p_request_id;
  IF FOUND THEN
    IF existing."idempotencyKey"=p_idempotency_key AND existing."destinationHash"=p_destination_hash
       AND existing."contentHash"=p_content_hash AND existing.provider=p_provider THEN RETURN existing.id; END IF;
    RAISE EXCEPTION 'Review-request idempotency binding conflict' USING ERRCODE='23505';
  END IF;
  IF request_row.status<>'PENDING' OR request_row."updatedAt" IS DISTINCT FROM p_expected_updated_at THEN RETURN NULL; END IF;
  SELECT * INTO evidence FROM public."CampaignConsentEvidenceEvent" e
  WHERE e."tenantId"=p_tenant_id AND e."patientId"=request_row."patientId" AND e."leadId" IS NULL
    AND e.channel=lower(request_row.channel::text) AND e.purpose='REPUTATION_REVIEW_REQUEST'
    AND e."occurredAt"<=mutation_time
  ORDER BY e."occurredAt" DESC,e.granted ASC,e."createdAt" DESC,e.id DESC LIMIT 1;
  IF NOT FOUND OR evidence.granted IS DISTINCT FROM true OR evidence."policyVersion" IS NULL
     OR evidence."disclosureTextHash" !~ '^[0-9a-f]{64}$' OR evidence."evidenceReference" IS NULL
     OR evidence.jurisdiction IS NULL OR evidence."captureMethod" NOT IN ('written','import_verified')
     OR NOT ((evidence."captureMethod"='written' AND evidence.source='patient_written')
       OR (evidence."captureMethod"='import_verified' AND evidence.source='verified_import'))
     OR (evidence."expiresAt" IS NOT NULL AND evidence."expiresAt"<=mutation_time) THEN
    RAISE EXCEPTION 'Purpose-specific review-request consent is unavailable' USING ERRCODE='42501';
  END IF;
  IF EXISTS (SELECT 1 FROM public."ConsentEvent" c WHERE c."tenantId"=p_tenant_id AND c."patientId"=request_row."patientId"
      AND c.purpose::text IN (request_row.channel::text,'MARKETING') AND c.granted=false AND c."occurredAt">=evidence."occurredAt")
    OR EXISTS (SELECT 1 FROM public."CommunicationConsent" c WHERE c."tenantId"=p_tenant_id AND c."patientId"=request_row."patientId"
      AND c."leadId" IS NULL AND c.channel=lower(request_row.channel::text) AND c.status='opted_out')
    OR EXISTS (SELECT 1 FROM public."CampaignSuppression" s WHERE s."tenantId"=p_tenant_id AND s."patientId"=request_row."patientId"
      AND s."leadId" IS NULL AND s.channel=lower(request_row.channel::text) AND s.active) THEN
    RAISE EXCEPTION 'Review request is suppressed or revoked' USING ERRCODE='42501';
  END IF;
  canonical_destination:=receptionist_canonical_suppression_destination(CASE WHEN request_row.channel::text='EMAIL' THEN patient_row.email ELSE patient_row.phone END);
  IF canonical_destination='' THEN RAISE EXCEPTION 'Review-request destination is unavailable' USING ERRCODE='23514'; END IF;
  raw_destination_hash:=encode(sha256(convert_to(canonical_destination,'UTF8')),'hex');
  IF EXISTS (SELECT 1 FROM public."CampaignDestinationSuppression" d WHERE d."tenantId"=p_tenant_id AND d."destinationHash"=raw_destination_hash
      AND d.channel IN (lower(request_row.channel::text),CASE WHEN request_row.channel::text='SMS' THEN 'whatsapp' ELSE lower(request_row.channel::text) END) AND d.active)
    OR EXISTS (SELECT 1 FROM public."ReceptionistOptOut" o WHERE o."tenantId"=p_tenant_id AND o."revokedAt" IS NULL
      AND o.channel::text IN ('ALL',request_row.channel::text)
      AND receptionist_canonical_suppression_destination(CASE WHEN request_row.channel::text='EMAIL' THEN o."contactEmail" ELSE o."contactPhone" END)=canonical_destination) THEN
    RAISE EXCEPTION 'Review-request destination is suppressed' USING ERRCODE='42501';
  END IF;
  INSERT INTO public."ReviewRequestDeliveryIntent"(id,"tenantId","branchId","reviewRequestId","patientId",channel,provider,
    "idempotencyKey","destinationHash","contentHash",state,"nextAttemptAt")
  VALUES(intent_id,p_tenant_id,request_row."branchId",request_row.id,request_row."patientId",lower(request_row.channel::text),p_provider,
    p_idempotency_key,p_destination_hash,p_content_hash,'QUEUED',mutation_time);
  UPDATE public."ReviewRequest" SET status='QUEUED',"updatedAt"=mutation_time WHERE id=request_row.id;
  INSERT INTO public."AuditEvent"(id,"tenantId","actorUserId",action,resource,"resourceId","requestId","ipAddress","userAgent",metadata,"occurredAt")
  VALUES(gen_random_uuid(),p_tenant_id,p_actor_user_id,'reviewRequest.deliveryQueued','reviewRequest',request_row.id::text,
    p_http_request_id,p_ip_address,p_user_agent,jsonb_build_object('intentId',intent_id,'channel',lower(request_row.channel::text),
    'provider',p_provider,'reasonHash',encode(sha256(convert_to(btrim(p_reason),'UTF8')),'hex'),'purpose','REPUTATION_REVIEW_REQUEST'),mutation_time);
  RETURN intent_id;
END
$fn$;

-- Worker-only attempt functions. CLAIMED/PENDING_PROVIDER ambiguity is sent
-- directly to DLQ by the caller; only definite failures receive bounded retry.
CREATE FUNCTION app_claim_review_request_delivery(
  p_tenant_id uuid,p_intent_id uuid,p_canonical_destination text,p_destination_hash text,p_content_hash text
)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public SET row_security=off AS $fn$
DECLARE claimed uuid; intent public."ReviewRequestDeliveryIntent"%ROWTYPE; patient public."Patient"%ROWTYPE;
  evidence public."CampaignConsentEvidenceEvent"%ROWTYPE; raw_destination_hash text; database_now timestamp(3):=clock_timestamp();
BEGIN
  IF NULLIF(current_setting('app.current_tenant_id',true),'') IS DISTINCT FROM p_tenant_id::text
    OR NULLIF(current_setting('app.current_context_source',true),'') IS DISTINCT FROM 'worker'
    OR p_destination_hash !~ '^[0-9a-f]{64}$' OR p_content_hash !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'Review-request worker context is invalid' USING ERRCODE='42501'; END IF;
  SELECT * INTO intent FROM public."ReviewRequestDeliveryIntent" WHERE id=p_intent_id AND "tenantId"=p_tenant_id FOR UPDATE;
  IF NOT FOUND OR intent.state NOT IN ('QUEUED','RETRY_PENDING') OR intent."nextAttemptAt">database_now
    OR intent."attemptCount">=intent."maxAttempts" OR intent."destinationHash"<>p_destination_hash
    OR intent."contentHash"<>p_content_hash THEN RETURN NULL; END IF;
  SELECT * INTO patient FROM public."Patient" WHERE id=intent."patientId" AND "tenantId"=p_tenant_id
    AND "branchId"=intent."branchId" AND "deletedAt" IS NULL FOR SHARE;
  IF NOT FOUND OR receptionist_canonical_suppression_destination(
      CASE WHEN intent.channel='email' THEN patient.email ELSE patient.phone END)<>p_canonical_destination THEN RETURN NULL; END IF;
  raw_destination_hash:=encode(sha256(convert_to(p_canonical_destination,'UTF8')),'hex');
  PERFORM pg_advisory_xact_lock(hashtextextended('crm-destination:'||p_tenant_id::text||':'||intent.channel||':'||raw_destination_hash,0));
  SELECT * INTO evidence FROM public."CampaignConsentEvidenceEvent" e
    WHERE e."tenantId"=p_tenant_id AND e."patientId"=intent."patientId" AND e."leadId" IS NULL
      AND e.channel=intent.channel AND e.purpose='REPUTATION_REVIEW_REQUEST' AND e."occurredAt"<=database_now
    ORDER BY e."occurredAt" DESC,e.granted ASC,e."createdAt" DESC,e.id DESC LIMIT 1;
  IF NOT FOUND OR evidence.granted IS DISTINCT FROM true OR evidence."policyVersion" IS NULL
    OR evidence."disclosureTextHash" !~ '^[0-9a-f]{64}$' OR evidence."evidenceReference" IS NULL
    OR evidence.jurisdiction IS NULL OR NOT ((evidence."captureMethod"='written' AND evidence.source='patient_written')
      OR (evidence."captureMethod"='import_verified' AND evidence.source='verified_import'))
    OR (evidence."expiresAt" IS NOT NULL AND evidence."expiresAt"<=database_now)
    OR EXISTS (SELECT 1 FROM public."ConsentEvent" c WHERE c."tenantId"=p_tenant_id AND c."patientId"=intent."patientId"
      AND c.purpose::text IN (upper(intent.channel),'MARKETING') AND c.granted=false AND c."occurredAt">=evidence."occurredAt")
    OR EXISTS (SELECT 1 FROM public."CommunicationConsent" c WHERE c."tenantId"=p_tenant_id AND c."patientId"=intent."patientId"
      AND c."leadId" IS NULL AND c.channel=intent.channel AND c.status='opted_out')
    OR EXISTS (SELECT 1 FROM public."CampaignSuppression" s WHERE s."tenantId"=p_tenant_id AND s."patientId"=intent."patientId"
      AND s."leadId" IS NULL AND s.channel=intent.channel AND s.active)
    OR EXISTS (SELECT 1 FROM public."CampaignDestinationSuppression" d WHERE d."tenantId"=p_tenant_id
      AND d."destinationHash"=raw_destination_hash AND d.channel IN (intent.channel,CASE WHEN intent.channel='sms' THEN 'whatsapp' ELSE intent.channel END) AND d.active)
    OR EXISTS (SELECT 1 FROM public."ReceptionistOptOut" o WHERE o."tenantId"=p_tenant_id AND o."revokedAt" IS NULL
      AND o.channel::text IN ('ALL',upper(intent.channel))
      AND receptionist_canonical_suppression_destination(CASE WHEN intent.channel='email' THEN o."contactEmail" ELSE o."contactPhone" END)=p_canonical_destination)
  THEN RETURN NULL; END IF;
  UPDATE public."ReviewRequestDeliveryIntent" SET state='CLAIMED',"attemptCount"="attemptCount"+1,
    "claimedAt"=database_now,"updatedAt"=database_now WHERE id=p_intent_id RETURNING id INTO claimed;
  RETURN claimed;
END
$fn$;

CREATE FUNCTION app_claim_review_request_provider_attempt(
  p_tenant_id uuid,p_intent_id uuid,p_attempt_key text
) RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public SET row_security=off AS $fn$
DECLARE intent public."ReviewRequestDeliveryIntent"%ROWTYPE; attempt_id uuid:=gen_random_uuid(); existing public."CampaignProviderIntent"%ROWTYPE;
BEGIN
  IF NULLIF(current_setting('app.current_tenant_id',true),'') IS DISTINCT FROM p_tenant_id::text
    OR NULLIF(current_setting('app.current_context_source',true),'') IS DISTINCT FROM 'worker'
    OR p_attempt_key !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'Review-request provider-attempt context is invalid' USING ERRCODE='42501';
  END IF;
  SELECT * INTO intent FROM public."ReviewRequestDeliveryIntent"
    WHERE "tenantId"=p_tenant_id AND id=p_intent_id FOR SHARE;
  IF NOT FOUND OR intent.state<>'CLAIMED' THEN RETURN NULL; END IF;
  SELECT * INTO existing FROM public."CampaignProviderIntent"
    WHERE "tenantId"=p_tenant_id AND "idempotencyKey"=p_attempt_key;
  IF FOUND THEN
    IF existing."reviewRequestDeliveryIntentId"=intent.id AND existing."attemptNumber"=intent."attemptCount"
      AND existing.purpose='reputation_review_request' THEN RETURN existing.id; END IF;
    RAISE EXCEPTION 'Review-request provider-attempt idempotency conflict' USING ERRCODE='23505';
  END IF;
  INSERT INTO public."CampaignProviderIntent"(id,"tenantId","reviewRequestDeliveryIntentId","attemptNumber","patientId",channel,
    "destinationHash",purpose,"contentHash","idempotencyKey",provider,state,"updatedAt")
  VALUES(attempt_id,p_tenant_id,intent.id,intent."attemptCount",intent."patientId",intent.channel,intent."destinationHash",
    'reputation_review_request',intent."contentHash",p_attempt_key,intent.provider,'CLAIMED',clock_timestamp());
  RETURN attempt_id;
END
$fn$;

CREATE FUNCTION app_complete_review_request_attempt(
  p_tenant_id uuid,p_intent_id uuid,p_attempt_id uuid,p_outcome text,p_provider_message_id text,p_failure_code text
) RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public SET row_security=off AS $fn$
DECLARE intent public."ReviewRequestDeliveryIntent"%ROWTYPE; attempt public."CampaignProviderIntent"%ROWTYPE;
  mutation_time timestamp(3):=clock_timestamp(); next_state text;
BEGIN
  IF NULLIF(current_setting('app.current_tenant_id',true),'') IS DISTINCT FROM p_tenant_id::text
    OR NULLIF(current_setting('app.current_context_source',true),'') IS DISTINCT FROM 'worker' THEN
    RAISE EXCEPTION 'Review-request worker context is invalid' USING ERRCODE='42501'; END IF;
  IF p_failure_code IS NOT NULL AND p_failure_code NOT IN
    ('SUPPRESSED','PROVIDER_REJECTED','AMBIGUOUS_PROVIDER_OUTCOME','PROVIDER_DELIVERY_FAILED','INVALID_DESTINATION','PROVIDER_NOT_CONFIGURED','AUTHORIZATION_BINDING_INVALID') THEN
    RAISE EXCEPTION 'Review-request failure code is invalid' USING ERRCODE='23514'; END IF;
  SELECT * INTO intent FROM public."ReviewRequestDeliveryIntent" WHERE id=p_intent_id AND "tenantId"=p_tenant_id FOR UPDATE;
  IF NOT FOUND OR intent.state<>'CLAIMED' THEN RETURN 'stale'; END IF;
  SELECT * INTO attempt FROM public."CampaignProviderIntent" WHERE id=p_attempt_id AND "tenantId"=p_tenant_id
    AND "reviewRequestDeliveryIntentId"=intent.id AND state='CLAIMED' FOR UPDATE;
  IF NOT FOUND THEN RETURN 'stale'; END IF;
  IF p_outcome='submitted' AND p_provider_message_id IS NOT NULL THEN
    UPDATE public."CampaignProviderIntent" SET state='SUBMITTED',"providerMessageId"=p_provider_message_id,
      "resultStatus"='pending',"submittedAt"=mutation_time,"updatedAt"=mutation_time WHERE id=attempt.id;
    UPDATE public."ReviewRequestDeliveryIntent" SET state='SUBMITTED',"providerMessageId"=p_provider_message_id,
      "submittedAt"=mutation_time,"lastFailureCode"=NULL,"updatedAt"=mutation_time WHERE id=p_intent_id;
    UPDATE public."ReviewRequest" SET status='SUBMITTED',"sentAt"=mutation_time,"updatedAt"=mutation_time WHERE id=intent."reviewRequestId";
    next_state:='submitted';
  ELSIF p_outcome='suppressed' THEN
    UPDATE public."CampaignProviderIntent" SET state='SUPPRESSED',"resultStatus"='suppressed',
      "failureReason"=coalesce(p_failure_code,'SUPPRESSED'),"completedAt"=mutation_time,"updatedAt"=mutation_time WHERE id=attempt.id;
    UPDATE public."ReviewRequestDeliveryIntent" SET state='SUPPRESSED',"lastFailureCode"=coalesce(p_failure_code,'SUPPRESSED'),
      "completedAt"=mutation_time,"updatedAt"=mutation_time WHERE id=p_intent_id;
    UPDATE public."ReviewRequest" SET status='SUPPRESSED',"updatedAt"=mutation_time WHERE id=intent."reviewRequestId";
    next_state:='suppressed';
  ELSIF p_outcome='definite_failure' AND intent."attemptCount"<intent."maxAttempts" THEN
    UPDATE public."CampaignProviderIntent" SET state='FAILED',"resultStatus"='failed',
      "failureReason"=coalesce(p_failure_code,'PROVIDER_REJECTED'),"completedAt"=mutation_time,"updatedAt"=mutation_time WHERE id=attempt.id;
    UPDATE public."ReviewRequestDeliveryIntent" SET state='RETRY_PENDING',"lastFailureCode"=coalesce(p_failure_code,'PROVIDER_REJECTED'),
      "nextAttemptAt"=mutation_time+make_interval(secs=least(3600,30*power(2,intent."attemptCount"-1))::int),"updatedAt"=mutation_time WHERE id=p_intent_id;
    UPDATE public."ReviewRequest" SET status='QUEUED',"updatedAt"=mutation_time WHERE id=intent."reviewRequestId";
    next_state:='retry_pending';
  ELSE
    UPDATE public."CampaignProviderIntent" SET state=CASE WHEN p_outcome='definite_failure' THEN 'FAILED' ELSE 'PENDING_PROVIDER' END,
      "resultStatus"=CASE WHEN p_outcome='definite_failure' THEN 'failed' ELSE 'pending' END,
      "failureReason"=coalesce(p_failure_code,'AMBIGUOUS_PROVIDER_OUTCOME'),
      "completedAt"=CASE WHEN p_outcome='definite_failure' THEN mutation_time ELSE NULL END,"updatedAt"=mutation_time WHERE id=attempt.id;
    UPDATE public."ReviewRequestDeliveryIntent" SET state='DLQ',"lastFailureCode"=coalesce(p_failure_code,'AMBIGUOUS_PROVIDER_OUTCOME'),
      "deadLetteredAt"=mutation_time,"completedAt"=mutation_time,"updatedAt"=mutation_time WHERE id=p_intent_id;
    UPDATE public."ReviewRequest" SET status='DLQ',"updatedAt"=mutation_time WHERE id=intent."reviewRequestId";
    INSERT INTO public."StaffTask"(id,"tenantId","branchId",title,priority,status,metadata,"updatedAt")
    SELECT gen_random_uuid(),intent."tenantId",intent."branchId",'Reconcile review-request delivery','high','OPEN',
      jsonb_build_object('source','review_request_delivery_dlq','intentId',intent.id::text,'reviewRequestId',intent."reviewRequestId"::text,
      'failureCode',coalesce(p_failure_code,'AMBIGUOUS_PROVIDER_OUTCOME')),mutation_time
    WHERE NOT EXISTS(SELECT 1 FROM public."StaffTask" t WHERE t."tenantId"=intent."tenantId" AND t.status IN ('OPEN','IN_PROGRESS')
      AND t.metadata->>'source'='review_request_delivery_dlq' AND t.metadata->>'intentId'=intent.id::text);
    next_state:='dlq';
  END IF;
  INSERT INTO public."AuditEvent"(id,"tenantId",action,resource,"resourceId",metadata,"occurredAt") VALUES(
    gen_random_uuid(),p_tenant_id,'reviewRequest.deliveryAttemptRecorded','reviewRequestDeliveryIntent',p_intent_id::text,
    jsonb_build_object('outcome',next_state,'attemptCount',intent."attemptCount",'failureCode',p_failure_code),mutation_time);
  RETURN next_state;
END
$fn$;

CREATE FUNCTION app_record_review_request_callback(
  p_tenant_id uuid,p_intent_id uuid,p_provider text,p_provider_account_id text,p_event_id text,
  p_provider_message_id text,p_payload_hash text,p_status text,p_request_id text,p_ip_address text,p_user_agent text
) RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public SET row_security=off AS $fn$
DECLARE intent public."ReviewRequestDeliveryIntent"%ROWTYPE; prior public."ReviewRequestDeliveryCallbackEvent"%ROWTYPE;
  event_id uuid:=gen_random_uuid(); mutation_time timestamp(3):=clock_timestamp(); mapped text;
BEGIN
  IF NULLIF(current_setting('app.current_tenant_id',true),'') IS DISTINCT FROM p_tenant_id::text
    OR NULLIF(current_setting('app.current_context_source',true),'') IS DISTINCT FROM 'webhook'
    OR p_provider<>'twilio' OR p_provider_account_id !~ '^AC[A-Za-z0-9]{16,64}$'
    OR p_provider_message_id !~ '^SM[A-Za-z0-9]{16,64}$'
    OR p_event_id !~ '^SM[A-Za-z0-9]{16,64}:[a-z_]{3,40}$'
    OR p_payload_hash !~ '^[0-9a-f]{64}$' OR p_status NOT IN ('accepted','sent','delivered','failed','undelivered','bounced')
    OR length(coalesce(p_request_id,'')) NOT BETWEEN 1 AND 200 OR length(coalesce(p_ip_address,'')) NOT BETWEEN 1 AND 64
    OR (p_user_agent IS NOT NULL AND length(p_user_agent)>1024) THEN
    RAISE EXCEPTION 'Review-request callback context is invalid' USING ERRCODE='42501'; END IF;
  SELECT * INTO intent FROM public."ReviewRequestDeliveryIntent" WHERE id=p_intent_id AND "tenantId"=p_tenant_id FOR UPDATE;
  IF NOT FOUND OR intent.provider<>p_provider OR intent."providerMessageId"<>p_provider_message_id THEN RETURN 'unmatched'; END IF;
  SELECT * INTO prior FROM public."ReviewRequestDeliveryCallbackEvent" WHERE provider=p_provider
    AND "providerAccountId"=p_provider_account_id AND "providerEventId"=p_event_id;
  IF FOUND THEN
    IF prior."tenantId"=p_tenant_id AND prior."intentId"=p_intent_id AND prior."providerMessageId"=p_provider_message_id
      AND prior."payloadHash"=p_payload_hash AND prior."statusCode"=p_status THEN RETURN 'duplicate'; END IF;
    RETURN 'collision';
  END IF;
  INSERT INTO public."ReviewRequestDeliveryCallbackEvent"(id,"tenantId","branchId","intentId",provider,"providerAccountId",
    "providerEventId","providerMessageId","payloadHash","statusCode")
  VALUES(event_id,p_tenant_id,intent."branchId",intent.id,p_provider,p_provider_account_id,p_event_id,p_provider_message_id,p_payload_hash,p_status);
  mapped:=CASE WHEN p_status='delivered' THEN 'delivered' WHEN p_status IN ('failed','undelivered','bounced') THEN 'failed' ELSE 'accepted' END;
  IF mapped='delivered' AND intent.state='SUBMITTED' THEN
    UPDATE public."CampaignProviderIntent" SET "resultStatus"='sent',"completedAt"=mutation_time,"updatedAt"=mutation_time
      WHERE "tenantId"=p_tenant_id AND "reviewRequestDeliveryIntentId"=intent.id
        AND "providerMessageId"=p_provider_message_id AND state='SUBMITTED' AND "completedAt" IS NULL;
    UPDATE public."ReviewRequestDeliveryIntent" SET state='DELIVERED',"completedAt"=mutation_time,"updatedAt"=mutation_time WHERE id=intent.id;
    UPDATE public."ReviewRequest" SET status='DELIVERED',"updatedAt"=mutation_time WHERE id=intent."reviewRequestId";
  ELSIF mapped='failed' AND intent.state='SUBMITTED' THEN
    UPDATE public."CampaignProviderIntent" SET "resultStatus"='failed',"failureReason"='PROVIDER_DELIVERY_FAILED',
      "completedAt"=mutation_time,"updatedAt"=mutation_time
      WHERE "tenantId"=p_tenant_id AND "reviewRequestDeliveryIntentId"=intent.id
        AND "providerMessageId"=p_provider_message_id AND state='SUBMITTED' AND "completedAt" IS NULL;
    IF intent."attemptCount"<intent."maxAttempts" THEN
      UPDATE public."ReviewRequestDeliveryIntent" SET state='RETRY_PENDING',"providerMessageId"=NULL,"lastFailureCode"='PROVIDER_DELIVERY_FAILED',
        "nextAttemptAt"=mutation_time+make_interval(secs=least(3600,30*power(2,intent."attemptCount"-1))::int),"updatedAt"=mutation_time WHERE id=intent.id;
      UPDATE public."ReviewRequest" SET status='QUEUED',"sentAt"=NULL,"updatedAt"=mutation_time WHERE id=intent."reviewRequestId";
    ELSE
      UPDATE public."ReviewRequestDeliveryIntent" SET state='DLQ',"lastFailureCode"='PROVIDER_DELIVERY_FAILED',
        "deadLetteredAt"=mutation_time,"completedAt"=mutation_time,"updatedAt"=mutation_time WHERE id=intent.id;
      UPDATE public."ReviewRequest" SET status='DLQ',"updatedAt"=mutation_time WHERE id=intent."reviewRequestId";
      INSERT INTO public."StaffTask"(id,"tenantId","branchId",title,priority,status,metadata,"updatedAt")
      SELECT gen_random_uuid(),intent."tenantId",intent."branchId",'Reconcile review-request delivery','high','OPEN',
        jsonb_build_object('source','review_request_delivery_dlq','intentId',intent.id::text,
          'reviewRequestId',intent."reviewRequestId"::text,'failureCode','PROVIDER_DELIVERY_FAILED'),mutation_time
      WHERE NOT EXISTS(SELECT 1 FROM public."StaffTask" t WHERE t."tenantId"=intent."tenantId"
        AND t.status IN ('OPEN','IN_PROGRESS') AND t.metadata->>'source'='review_request_delivery_dlq'
        AND t.metadata->>'intentId'=intent.id::text);
    END IF;
  END IF;
  INSERT INTO public."AuditEvent"(id,"tenantId",action,resource,"resourceId","requestId","ipAddress","userAgent",metadata,"occurredAt")
  VALUES(gen_random_uuid(),p_tenant_id,'reviewRequest.deliveryCallbackRecorded','reviewRequestDeliveryCallbackEvent',event_id::text,
    p_request_id,p_ip_address,p_user_agent,jsonb_build_object('intentId',intent.id,'provider',p_provider,'status',mapped),mutation_time);
  RETURN 'claimed';
END
$fn$;

CREATE FUNCTION app_requeue_review_request_dlq(
  p_tenant_id uuid,p_actor_user_id uuid,p_intent_id uuid,p_reason text,p_request_id text,p_ip_address text,p_user_agent text
) RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public SET row_security=off AS $fn$
DECLARE intent public."ReviewRequestDeliveryIntent"%ROWTYPE; actor_branch uuid; mutation_time timestamp(3):=clock_timestamp();
BEGIN
  actor_branch:=app_reputation_authorized_branch(p_tenant_id,p_actor_user_id);
  IF length(btrim(coalesce(p_reason,''))) NOT BETWEEN 3 AND 500 THEN RAISE EXCEPTION 'DLQ reconciliation reason is invalid' USING ERRCODE='23514'; END IF;
  SELECT * INTO intent FROM public."ReviewRequestDeliveryIntent" WHERE id=p_intent_id AND "tenantId"=p_tenant_id FOR UPDATE;
  IF NOT FOUND OR intent.state<>'DLQ' OR intent."attemptCount">=5 THEN RETURN NULL; END IF;
  IF actor_branch IS NOT NULL AND intent."branchId" IS DISTINCT FROM actor_branch THEN RAISE EXCEPTION 'Intent belongs to another branch' USING ERRCODE='42501'; END IF;
  UPDATE public."ReviewRequestDeliveryIntent" SET state='RETRY_PENDING',"maxAttempts"=intent."attemptCount"+1,"providerMessageId"=NULL,
    "lastFailureCode"=NULL,"nextAttemptAt"=mutation_time,"deadLetteredAt"=NULL,"completedAt"=NULL,"updatedAt"=mutation_time WHERE id=intent.id;
  UPDATE public."ReviewRequest" SET status='QUEUED',"sentAt"=NULL,"updatedAt"=mutation_time WHERE id=intent."reviewRequestId";
  UPDATE public."StaffTask" SET status='COMPLETED',"updatedAt"=mutation_time,
    metadata=metadata||jsonb_build_object('resolution','manual_requeue','requiresStaffReconciliation',false)
  WHERE "tenantId"=p_tenant_id AND status IN ('OPEN','IN_PROGRESS') AND metadata->>'source'='review_request_delivery_dlq' AND metadata->>'intentId'=intent.id::text;
  INSERT INTO public."AuditEvent"(id,"tenantId","actorUserId",action,resource,"resourceId","requestId","ipAddress","userAgent",metadata,"occurredAt")
  VALUES(gen_random_uuid(),p_tenant_id,p_actor_user_id,'reviewRequest.deliveryRequeued','reviewRequestDeliveryIntent',intent.id::text,
    p_request_id,p_ip_address,p_user_agent,jsonb_build_object('reasonHash',encode(sha256(convert_to(btrim(p_reason),'UTF8')),'hex'),
      'authorizedAttemptNumber',intent."attemptCount"+1,'boundedManualAttempt',true),mutation_time);
  RETURN intent.id;
END
$fn$;

CREATE FUNCTION app_reconcile_stale_review_request_claims(p_tenant_id uuid)
RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public SET row_security=off AS $fn$
DECLARE intent public."ReviewRequestDeliveryIntent"%ROWTYPE; reconciled integer:=0; mutation_time timestamp(3):=clock_timestamp();
BEGIN
  IF NULLIF(current_setting('app.current_tenant_id',true),'') IS DISTINCT FROM p_tenant_id::text
    OR NULLIF(current_setting('app.current_context_source',true),'') IS DISTINCT FROM 'worker' THEN
    RAISE EXCEPTION 'Review-request stale-claim reconciliation context is invalid' USING ERRCODE='42501'; END IF;
  FOR intent IN SELECT * FROM public."ReviewRequestDeliveryIntent" i
    WHERE i."tenantId"=p_tenant_id AND i.state='CLAIMED' AND i."claimedAt"<=mutation_time-interval '5 minutes'
    ORDER BY i."claimedAt" FOR UPDATE SKIP LOCKED LIMIT 100
  LOOP
    UPDATE public."CampaignProviderIntent" SET state='PENDING_PROVIDER',"resultStatus"='pending',
      "failureReason"='AMBIGUOUS_PROVIDER_OUTCOME',"updatedAt"=mutation_time
      WHERE "tenantId"=p_tenant_id AND "reviewRequestDeliveryIntentId"=intent.id AND state='CLAIMED';
    UPDATE public."ReviewRequestDeliveryIntent" SET state='DLQ',"lastFailureCode"='AMBIGUOUS_PROVIDER_OUTCOME',
      "deadLetteredAt"=mutation_time,"completedAt"=mutation_time,"updatedAt"=mutation_time WHERE id=intent.id;
    UPDATE public."ReviewRequest" SET status='DLQ',"updatedAt"=mutation_time WHERE id=intent."reviewRequestId";
    INSERT INTO public."StaffTask"(id,"tenantId","branchId",title,priority,status,metadata,"updatedAt")
    SELECT gen_random_uuid(),p_tenant_id,intent."branchId",'Reconcile review-request delivery','high','OPEN',
      jsonb_build_object('source','review_request_delivery_dlq','intentId',intent.id::text,
        'reviewRequestId',intent."reviewRequestId"::text,'failureCode','AMBIGUOUS_PROVIDER_OUTCOME'),mutation_time
    WHERE NOT EXISTS(SELECT 1 FROM public."StaffTask" t WHERE t."tenantId"=p_tenant_id AND t.status IN ('OPEN','IN_PROGRESS')
      AND t.metadata->>'source'='review_request_delivery_dlq' AND t.metadata->>'intentId'=intent.id::text);
    INSERT INTO public."AuditEvent"(id,"tenantId",action,resource,"resourceId",metadata,"occurredAt")
      VALUES(gen_random_uuid(),p_tenant_id,'reviewRequest.staleClaimDeadLettered','reviewRequestDeliveryIntent',intent.id::text,
        jsonb_build_object('failureCode','AMBIGUOUS_PROVIDER_OUTCOME'),mutation_time);
    reconciled:=reconciled+1;
  END LOOP;
  RETURN reconciled;
END
$fn$;

CREATE FUNCTION app_dead_letter_review_request_preflight(p_tenant_id uuid,p_intent_id uuid,p_failure_code text)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public SET row_security=off AS $fn$
DECLARE intent public."ReviewRequestDeliveryIntent"%ROWTYPE; mutation_time timestamp(3):=clock_timestamp();
BEGIN
  IF NULLIF(current_setting('app.current_tenant_id',true),'') IS DISTINCT FROM p_tenant_id::text
    OR NULLIF(current_setting('app.current_context_source',true),'') IS DISTINCT FROM 'worker'
    OR p_failure_code NOT IN ('INVALID_DESTINATION','AUTHORIZATION_BINDING_INVALID') THEN
    RAISE EXCEPTION 'Review-request preflight failure context is invalid' USING ERRCODE='42501'; END IF;
  SELECT * INTO intent FROM public."ReviewRequestDeliveryIntent" WHERE "tenantId"=p_tenant_id AND id=p_intent_id
    AND state IN ('QUEUED','RETRY_PENDING') FOR UPDATE;
  IF NOT FOUND THEN RETURN NULL; END IF;
  UPDATE public."ReviewRequestDeliveryIntent" SET state='DLQ',"lastFailureCode"=p_failure_code,
    "deadLetteredAt"=mutation_time,"completedAt"=mutation_time,"updatedAt"=mutation_time WHERE id=intent.id;
  UPDATE public."ReviewRequest" SET status='DLQ',"updatedAt"=mutation_time WHERE id=intent."reviewRequestId";
  INSERT INTO public."StaffTask"(id,"tenantId","branchId",title,priority,status,metadata,"updatedAt") VALUES(
    gen_random_uuid(),p_tenant_id,intent."branchId",'Reconcile review-request delivery','high','OPEN',
    jsonb_build_object('source','review_request_delivery_dlq','intentId',intent.id::text,
      'reviewRequestId',intent."reviewRequestId"::text,'failureCode',p_failure_code),mutation_time);
  INSERT INTO public."AuditEvent"(id,"tenantId",action,resource,"resourceId",metadata,"occurredAt") VALUES(
    gen_random_uuid(),p_tenant_id,'reviewRequest.preflightDeadLettered','reviewRequestDeliveryIntent',intent.id::text,
    jsonb_build_object('failureCode',p_failure_code),mutation_time);
  RETURN intent.id;
END
$fn$;

REVOKE ALL ON FUNCTION app_transition_reputation_case(uuid,uuid,uuid,timestamp,text,text,text,text,text) FROM PUBLIC,app_rls;
GRANT EXECUTE ON FUNCTION app_transition_reputation_case(uuid,uuid,uuid,timestamp,text,text,text,text,text) TO app_rls;
REVOKE ALL ON FUNCTION app_create_review_request(uuid,uuid,uuid,uuid,text,text,text,text,text,text) FROM PUBLIC,app_rls;
GRANT EXECUTE ON FUNCTION app_create_review_request(uuid,uuid,uuid,uuid,text,text,text,text,text,text) TO app_rls;
REVOKE ALL ON FUNCTION app_queue_review_request_delivery(uuid,uuid,uuid,timestamp,text,text,text,text,text,text,text,text) FROM PUBLIC,app_rls;
GRANT EXECUTE ON FUNCTION app_queue_review_request_delivery(uuid,uuid,uuid,timestamp,text,text,text,text,text,text,text,text) TO app_rls;
REVOKE ALL ON FUNCTION app_claim_review_request_delivery(uuid,uuid,text,text,text) FROM PUBLIC,app_rls;
GRANT EXECUTE ON FUNCTION app_claim_review_request_delivery(uuid,uuid,text,text,text) TO app_rls;
REVOKE ALL ON FUNCTION app_claim_review_request_provider_attempt(uuid,uuid,text) FROM PUBLIC,app_rls;
GRANT EXECUTE ON FUNCTION app_claim_review_request_provider_attempt(uuid,uuid,text) TO app_rls;
REVOKE ALL ON FUNCTION app_complete_review_request_attempt(uuid,uuid,uuid,text,text,text) FROM PUBLIC,app_rls;
GRANT EXECUTE ON FUNCTION app_complete_review_request_attempt(uuid,uuid,uuid,text,text,text) TO app_rls;
REVOKE ALL ON FUNCTION app_record_review_request_callback(uuid,uuid,text,text,text,text,text,text,text,text,text) FROM PUBLIC,app_rls;
GRANT EXECUTE ON FUNCTION app_record_review_request_callback(uuid,uuid,text,text,text,text,text,text,text,text,text) TO app_rls;
REVOKE ALL ON FUNCTION app_requeue_review_request_dlq(uuid,uuid,uuid,text,text,text,text) FROM PUBLIC,app_rls;
GRANT EXECUTE ON FUNCTION app_requeue_review_request_dlq(uuid,uuid,uuid,text,text,text,text) TO app_rls;
REVOKE ALL ON FUNCTION app_reconcile_stale_review_request_claims(uuid) FROM PUBLIC,app_rls;
GRANT EXECUTE ON FUNCTION app_reconcile_stale_review_request_claims(uuid) TO app_rls;
REVOKE ALL ON FUNCTION app_dead_letter_review_request_preflight(uuid,uuid,text) FROM PUBLIC,app_rls;
GRANT EXECUTE ON FUNCTION app_dead_letter_review_request_preflight(uuid,uuid,text) TO app_rls;

ALTER TABLE "ReviewRequestDeliveryIntent" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "ReviewRequestDeliveryIntent" FORCE ROW LEVEL SECURITY;
CREATE POLICY rls_review_request_intent_select ON "ReviewRequestDeliveryIntent" FOR SELECT TO app_rls USING (app_rls_tenant_allowed("tenantId"));
ALTER TABLE "ReviewRequestDeliveryCallbackEvent" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "ReviewRequestDeliveryCallbackEvent" FORCE ROW LEVEL SECURITY;
CREATE POLICY rls_review_request_callback_select ON "ReviewRequestDeliveryCallbackEvent" FOR SELECT TO app_rls USING (app_rls_tenant_allowed("tenantId"));

REVOKE UPDATE,DELETE ON TABLE "ReputationCase" FROM app_rls;
REVOKE UPDATE,DELETE ON TABLE "ReviewRequest" FROM app_rls;
REVOKE ALL ON TABLE "ReviewRequestDeliveryIntent","ReviewRequestDeliveryCallbackEvent" FROM PUBLIC,app_rls;
GRANT SELECT ON TABLE "ReviewRequestDeliveryIntent","ReviewRequestDeliveryCallbackEvent" TO app_rls;
GRANT SELECT ON TABLE "ReviewRequest" TO app_rls;
