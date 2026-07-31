-- A callback claim is a tenant-scoped runtime operation even though the
-- provider event key is globally serialized.  SECURITY DEFINER deliberately
-- bypasses table RLS for the collision lookup, so validate the complete,
-- persisted runtime context before taking a lock, reading, or writing.
CREATE OR REPLACE FUNCTION app_claim_campaign_delivery_callback(
  p_tenant_id uuid, p_delivery_id uuid, p_provider text,
  p_provider_account_id text, p_provider_event_id text,
  p_provider_message_id text, p_payload_hash text, p_status_code text
) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public SET row_security = off
AS $claim$
DECLARE prior "CampaignDeliveryCallbackEvent"%ROWTYPE;
BEGIN
  IF NULLIF(current_setting('app.current_context_source', true), '') IS DISTINCT FROM 'webhook'
     OR NULLIF(current_setting('app.current_actor_role', true), '') IS DISTINCT FROM 'WEBHOOK'
     OR NOT public.app_rls_tenant_allowed(p_tenant_id) THEN
    RAISE EXCEPTION 'campaign callback tenant context denied' USING ERRCODE='42501';
  END IF;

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
