-- CRM provider evidence hardening.  Outcome evidence is append/forward-only at
-- the database boundary; application-role mistakes cannot erase or rewrite it.

DROP TRIGGER IF EXISTS "CampaignProviderIntent_binding_state_guard" ON "CampaignProviderIntent";
DROP FUNCTION IF EXISTS app_campaign_provider_intent_guard();
CREATE FUNCTION app_campaign_provider_intent_guard()
RETURNS trigger LANGUAGE plpgsql
SECURITY DEFINER SET search_path = pg_catalog, public
AS $guard$
DECLARE delivery "CampaignDelivery"%ROWTYPE;
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'CampaignProviderIntent cannot be deleted' USING ERRCODE='42501';
  END IF;

  IF TG_OP = 'INSERT' THEN
    IF NEW.state <> 'CLAIMED'
       OR num_nonnulls(NEW."providerMessageId",NEW."resultStatus",NEW."failureReason",NEW."submittedAt",NEW."completedAt") <> 0 THEN
      RAISE EXCEPTION 'CampaignProviderIntent must begin as an outcome-free CLAIMED intent' USING ERRCODE='23514';
    END IF;
    IF NEW.purpose = 'marketing_campaign' THEN
      IF NEW."campaignDeliveryId" IS NULL THEN
        RAISE EXCEPTION 'marketing intent requires CampaignDelivery' USING ERRCODE='23514';
      END IF;
      SELECT * INTO delivery FROM "CampaignDelivery"
       WHERE "tenantId"=NEW."tenantId" AND id=NEW."campaignDeliveryId";
      IF NOT FOUND OR ROW(delivery.channel,delivery."destinationHash",delivery."contentHash",
          delivery.provider,delivery."idempotencyKey",delivery."patientId",delivery."leadId")
        IS DISTINCT FROM ROW(NEW.channel,NEW."destinationHash",NEW."contentHash",
          NEW.provider,NEW."idempotencyKey",NEW."patientId",NEW."leadId") THEN
        RAISE EXCEPTION 'marketing intent does not exactly match CampaignDelivery authorization' USING ERRCODE='23514';
      END IF;
    END IF;
    RETURN NEW;
  END IF;

  IF ROW(OLD."tenantId",OLD."campaignDeliveryId",OLD."patientId",OLD."leadId",OLD.channel,
         OLD."destinationHash",OLD.purpose,OLD."contentHash",OLD."idempotencyKey",OLD.provider,OLD."claimedAt")
     IS DISTINCT FROM
     ROW(NEW."tenantId",NEW."campaignDeliveryId",NEW."patientId",NEW."leadId",NEW.channel,
         NEW."destinationHash",NEW.purpose,NEW."contentHash",NEW."idempotencyKey",NEW.provider,NEW."claimedAt") THEN
    RAISE EXCEPTION 'CampaignProviderIntent binding is immutable' USING ERRCODE='42501';
  END IF;
  IF OLD.state IS DISTINCT FROM NEW.state AND NOT (
    (OLD.state='CLAIMED' AND NEW.state IN ('SUBMITTED','FAILED','SUPPRESSED','PENDING_PROVIDER')) OR
    (OLD.state='PENDING_PROVIDER' AND NEW.state IN ('SUBMITTED','FAILED'))
  ) THEN
    RAISE EXCEPTION 'CampaignProviderIntent state transition is not forward-only' USING ERRCODE='23514';
  END IF;
  IF OLD."providerMessageId" IS NOT NULL AND OLD."providerMessageId" IS DISTINCT FROM NEW."providerMessageId" THEN
    RAISE EXCEPTION 'providerMessageId is immutable after acceptance' USING ERRCODE='42501';
  END IF;
  IF OLD."submittedAt" IS NOT NULL AND OLD."submittedAt" IS DISTINCT FROM NEW."submittedAt" THEN
    RAISE EXCEPTION 'submittedAt is immutable' USING ERRCODE='42501';
  END IF;
  IF OLD."completedAt" IS NOT NULL AND OLD."completedAt" IS DISTINCT FROM NEW."completedAt" THEN
    RAISE EXCEPTION 'completedAt is immutable' USING ERRCODE='42501';
  END IF;
  IF OLD."failureReason" IS NOT NULL AND OLD."failureReason" IS DISTINCT FROM NEW."failureReason" THEN
    RAISE EXCEPTION 'failureReason is immutable once recorded' USING ERRCODE='42501';
  END IF;
  IF OLD."resultStatus" IN ('sent','failed','suppressed') AND OLD."resultStatus" IS DISTINCT FROM NEW."resultStatus" THEN
    RAISE EXCEPTION 'terminal resultStatus is immutable' USING ERRCODE='42501';
  END IF;
  IF NEW.state='SUBMITTED' AND (NEW."providerMessageId" IS NULL OR NEW."submittedAt" IS NULL OR NEW."resultStatus" IS NULL) THEN
    RAISE EXCEPTION 'SUBMITTED intent requires provider acceptance evidence' USING ERRCODE='23514';
  END IF;
  IF NEW.state IN ('FAILED','SUPPRESSED') AND (NEW."completedAt" IS NULL OR NEW."resultStatus" IS NULL) THEN
    RAISE EXCEPTION 'terminal intent requires result and completedAt' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END $guard$;
REVOKE ALL ON FUNCTION app_campaign_provider_intent_guard() FROM PUBLIC;
CREATE TRIGGER "CampaignProviderIntent_binding_state_guard"
BEFORE INSERT OR UPDATE OR DELETE ON "CampaignProviderIntent"
FOR EACH ROW EXECUTE FUNCTION app_campaign_provider_intent_guard();

DROP TRIGGER IF EXISTS "CampaignDelivery_binding_guard" ON "CampaignDelivery";
DROP FUNCTION IF EXISTS app_campaign_delivery_binding_guard();
CREATE FUNCTION app_campaign_delivery_binding_guard()
RETURNS trigger LANGUAGE plpgsql
SECURITY DEFINER SET search_path = pg_catalog, public
AS $guard$
BEGIN
  IF TG_OP='DELETE' THEN
    RAISE EXCEPTION 'CampaignDelivery evidence cannot be deleted' USING ERRCODE='42501';
  END IF;
  IF TG_OP='UPDATE' THEN
    IF ROW(OLD."tenantId",OLD."campaignId",OLD."patientId",OLD."leadId",OLD.channel,
           OLD."destinationHash",OLD."contentHash",OLD."idempotencyKey",OLD.provider)
       IS DISTINCT FROM
       ROW(NEW."tenantId",NEW."campaignId",NEW."patientId",NEW."leadId",NEW.channel,
           NEW."destinationHash",NEW."contentHash",NEW."idempotencyKey",NEW.provider) THEN
      RAISE EXCEPTION 'CampaignDelivery authorization binding is immutable' USING ERRCODE='42501';
    END IF;
    IF OLD.status IS DISTINCT FROM NEW.status AND NOT (
      (OLD.status='pending' AND NEW.status IN ('sent','failed','suppressed')) OR
      (OLD.status='setup_required' AND NEW.status IN ('pending','failed','suppressed'))
    ) THEN
      RAISE EXCEPTION 'CampaignDelivery status transition is not forward-only' USING ERRCODE='23514';
    END IF;
    IF OLD."providerMessageId" IS NOT NULL AND OLD."providerMessageId" IS DISTINCT FROM NEW."providerMessageId" THEN
      RAISE EXCEPTION 'CampaignDelivery providerMessageId is immutable after acceptance' USING ERRCODE='42501';
    END IF;
    IF OLD."sentAt" IS NOT NULL AND OLD."sentAt" IS DISTINCT FROM NEW."sentAt" THEN
      RAISE EXCEPTION 'CampaignDelivery sentAt is immutable' USING ERRCODE='42501';
    END IF;
  END IF;
  RETURN NEW;
END $guard$;
REVOKE ALL ON FUNCTION app_campaign_delivery_binding_guard() FROM PUBLIC;
CREATE TRIGGER "CampaignDelivery_binding_guard"
BEFORE UPDATE OR DELETE ON "CampaignDelivery"
FOR EACH ROW EXECUTE FUNCTION app_campaign_delivery_binding_guard();

ALTER TABLE "CampaignDelivery" DROP CONSTRAINT "CampaignDelivery_campaignId_fkey";
ALTER TABLE "CampaignDelivery" ADD CONSTRAINT "CampaignDelivery_campaignId_fkey"
  FOREIGN KEY ("tenantId","campaignId") REFERENCES "Campaign"("tenantId",id)
  ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;
REVOKE DELETE ON TABLE "CampaignDelivery" FROM app_rls;
DROP POLICY IF EXISTS "CampaignLegacyIntegrityEvent_insert" ON "CampaignLegacyIntegrityEvent";
REVOKE INSERT, UPDATE, DELETE ON TABLE "CampaignLegacyIntegrityEvent", "CampaignLegacyApprovalSnapshot" FROM app_rls;

-- Immutable callback claim binds an event to its provider account, tenant,
-- accepted message, and exact payload digest.  The global provider event key
-- makes cross-tenant/event collisions fail closed.
CREATE TABLE "CampaignDeliveryCallbackEvent" (
  "id" UUID NOT NULL,
  "tenantId" UUID NOT NULL,
  "campaignDeliveryId" UUID NOT NULL,
  provider TEXT NOT NULL,
  "providerAccountId" TEXT NOT NULL,
  "providerEventId" TEXT NOT NULL,
  "providerMessageId" TEXT NOT NULL,
  "payloadHash" TEXT NOT NULL,
  "statusCode" TEXT NOT NULL,
  "receivedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "CampaignDeliveryCallbackEvent_pkey" PRIMARY KEY (id),
  CONSTRAINT "CampaignDeliveryCallbackEvent_bounded_check" CHECK (
    length(provider) BETWEEN 1 AND 40 AND length("providerAccountId") BETWEEN 1 AND 160
    AND length("providerEventId") BETWEEN 1 AND 240 AND length("providerMessageId") BETWEEN 1 AND 240
    AND "payloadHash" ~ '^[0-9a-f]{64}$' AND length("statusCode") BETWEEN 1 AND 80
  ),
  CONSTRAINT "CampaignDeliveryCallbackEvent_tenant_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"(id) ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "CampaignDeliveryCallbackEvent_delivery_fkey" FOREIGN KEY ("tenantId","campaignDeliveryId") REFERENCES "CampaignDelivery"("tenantId",id) ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "CampaignDeliveryCallbackEvent_provider_event_key"
  ON "CampaignDeliveryCallbackEvent"(provider,"providerAccountId","providerEventId");
CREATE UNIQUE INDEX "CampaignDeliveryCallbackEvent_tenantId_id_key"
  ON "CampaignDeliveryCallbackEvent"("tenantId",id);
CREATE INDEX "CampaignDeliveryCallbackEvent_delivery_received_idx"
  ON "CampaignDeliveryCallbackEvent"("tenantId","campaignDeliveryId","receivedAt" DESC);
CREATE TRIGGER "CampaignDeliveryCallbackEvent_immutable" BEFORE UPDATE OR DELETE ON "CampaignDeliveryCallbackEvent"
  FOR EACH ROW EXECUTE FUNCTION app_campaign_legacy_integrity_immutable();
ALTER TABLE "CampaignDeliveryCallbackEvent" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "CampaignDeliveryCallbackEvent" FORCE ROW LEVEL SECURITY;
CREATE POLICY "CampaignDeliveryCallbackEvent_select" ON "CampaignDeliveryCallbackEvent" FOR SELECT TO app_rls USING (app_rls_tenant_allowed("tenantId"));
REVOKE ALL ON TABLE "CampaignDeliveryCallbackEvent" FROM PUBLIC, app_rls;
GRANT SELECT ON TABLE "CampaignDeliveryCallbackEvent" TO app_rls;

-- Global collision-safe claim.  The runtime never performs an unscoped table
-- read: this bounded function serializes the provider/account/event namespace,
-- validates the resolved tenant/message binding, records a mandatory tenant
-- audit on collision, and returns a result for the route after commit.
CREATE FUNCTION app_claim_campaign_delivery_callback(
  p_tenant_id uuid, p_delivery_id uuid, p_provider text,
  p_provider_account_id text, p_provider_event_id text,
  p_provider_message_id text, p_payload_hash text, p_status_code text
) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public SET row_security = off
AS $claim$
DECLARE prior "CampaignDeliveryCallbackEvent"%ROWTYPE;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended(
    'crm-delivery-callback:' || p_provider || ':' || p_provider_account_id || ':' || p_provider_event_id, 0));
  SELECT * INTO prior FROM "CampaignDeliveryCallbackEvent"
   WHERE provider=p_provider AND "providerAccountId"=p_provider_account_id
     AND "providerEventId"=p_provider_event_id;
  IF FOUND THEN
    IF prior."tenantId"=p_tenant_id AND prior."campaignDeliveryId"=p_delivery_id
       AND prior."providerMessageId"=p_provider_message_id
       AND prior."payloadHash"=p_payload_hash AND prior."statusCode"=p_status_code THEN
      RETURN 'duplicate';
    END IF;
    INSERT INTO "AuditEvent" (id,"tenantId",action,resource,"resourceId",metadata)
    VALUES (gen_random_uuid(),p_tenant_id,'campaign.delivery.callback_collision_rejected',
      'campaignDelivery',p_delivery_id::text,jsonb_build_object(
        'provider',p_provider,'providerStatusCode',p_status_code,'bindingCollision',true));
    RETURN 'collision';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM "CampaignDelivery"
    WHERE "tenantId"=p_tenant_id AND id=p_delivery_id
      AND provider=p_provider AND "providerMessageId"=p_provider_message_id) THEN
    RETURN 'unmatched';
  END IF;
  INSERT INTO "CampaignDeliveryCallbackEvent" (
    id,"tenantId","campaignDeliveryId",provider,"providerAccountId","providerEventId",
    "providerMessageId","payloadHash","statusCode"
  ) VALUES (gen_random_uuid(),p_tenant_id,p_delivery_id,p_provider,p_provider_account_id,
    p_provider_event_id,p_provider_message_id,p_payload_hash,p_status_code);
  RETURN 'claimed';
END $claim$;
REVOKE ALL ON FUNCTION app_claim_campaign_delivery_callback(uuid,uuid,text,text,text,text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_claim_campaign_delivery_callback(uuid,uuid,text,text,text,text,text,text) TO app_rls;
