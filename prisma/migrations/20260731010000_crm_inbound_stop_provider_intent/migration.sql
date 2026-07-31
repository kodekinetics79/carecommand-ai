-- CRM inbound STOP and provider-submission safety boundary.
-- Additive only: existing delivery/audit evidence is retained.

ALTER TABLE "CampaignDelivery" ADD COLUMN "destinationHash" TEXT;
CREATE UNIQUE INDEX "Campaign_tenantId_id_key" ON "Campaign"("tenantId", "id");
CREATE UNIQUE INDEX "CampaignDelivery_tenantId_id_key" ON "CampaignDelivery"("tenantId", "id");
CREATE INDEX "CampaignDelivery_tenantId_channel_destinationHash_status_idx"
  ON "CampaignDelivery"("tenantId", "channel", "destinationHash", "status");

CREATE TABLE "CampaignProviderIngressMapping" (
  "id" UUID NOT NULL,
  "tenantId" UUID NOT NULL,
  "provider" TEXT NOT NULL,
  "providerAccountId" TEXT NOT NULL,
  "inboundDestinationCanonical" TEXT NOT NULL,
  "lookupKey" TEXT NOT NULL,
  "active" BOOLEAN NOT NULL DEFAULT true,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "CampaignProviderIngressMapping_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "CampaignProviderIngressMapping_lookup_hash_check" CHECK ("lookupKey" ~ '^[0-9a-f]{64}$'),
  CONSTRAINT "CampaignProviderIngressMapping_bounded_check" CHECK (
    "provider" IN ('internal_hmac_gateway', 'twilio')
    AND length("providerAccountId") BETWEEN 1 AND 160
    AND length("inboundDestinationCanonical") BETWEEN 3 AND 320
  )
);
CREATE UNIQUE INDEX "CampaignProviderIngressMapping_lookupKey_key"
  ON "CampaignProviderIngressMapping"("lookupKey");
CREATE UNIQUE INDEX "CampaignProviderIngressMapping_tenantId_id_key"
  ON "CampaignProviderIngressMapping"("tenantId", "id");
CREATE UNIQUE INDEX "CampaignProviderIngressMapping_active_owner_key"
  ON "CampaignProviderIngressMapping"("provider", "providerAccountId", "inboundDestinationCanonical")
  WHERE "active";
CREATE INDEX "CampaignProviderIngressMapping_tenantId_provider_active_idx"
  ON "CampaignProviderIngressMapping"("tenantId", "provider", "active");

CREATE TABLE "CampaignInboundEvent" (
  "id" UUID NOT NULL,
  "tenantId" UUID NOT NULL,
  "ingressMappingId" UUID NOT NULL,
  "provider" TEXT NOT NULL,
  "providerAccountId" TEXT NOT NULL,
  "providerEventId" TEXT NOT NULL,
  "destinationHash" TEXT NOT NULL,
  "senderHash" TEXT NOT NULL,
  "payloadHash" TEXT NOT NULL,
  "normalizedKeyword" TEXT,
  "identityMatchCount" INTEGER NOT NULL DEFAULT 0,
  "outcome" TEXT NOT NULL,
  "occurredAt" TIMESTAMP(3),
  "receivedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "CampaignInboundEvent_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "CampaignInboundEvent_hashes_check" CHECK (
    "destinationHash" ~ '^[0-9a-f]{64}$'
    AND "senderHash" ~ '^[0-9a-f]{64}$'
    AND "payloadHash" ~ '^[0-9a-f]{64}$'
  ),
  CONSTRAINT "CampaignInboundEvent_bounded_check" CHECK (
    length("provider") BETWEEN 1 AND 40
    AND length("providerAccountId") BETWEEN 1 AND 160
    AND length("providerEventId") BETWEEN 1 AND 200
    AND ("normalizedKeyword" IS NULL OR length("normalizedKeyword") <= 24)
    AND length("outcome") BETWEEN 1 AND 40
    AND "identityMatchCount" BETWEEN 0 AND 1000
  )
);
CREATE UNIQUE INDEX "CampaignInboundEvent_provider_providerAccountId_providerEventId_key"
  ON "CampaignInboundEvent"("provider", "providerAccountId", "providerEventId");
CREATE UNIQUE INDEX "CampaignInboundEvent_tenantId_id_key"
  ON "CampaignInboundEvent"("tenantId", "id");
CREATE INDEX "CampaignInboundEvent_tenantId_receivedAt_idx"
  ON "CampaignInboundEvent"("tenantId", "receivedAt");

CREATE TABLE "CampaignDestinationSuppression" (
  "id" UUID NOT NULL,
  "tenantId" UUID NOT NULL,
  "channel" TEXT NOT NULL,
  "destinationHash" TEXT NOT NULL,
  "reason" TEXT NOT NULL,
  "sourceInboundEventId" UUID,
  "active" BOOLEAN NOT NULL DEFAULT true,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "CampaignDestinationSuppression_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "CampaignDestinationSuppression_hash_check" CHECK ("destinationHash" ~ '^[0-9a-f]{64}$'),
  CONSTRAINT "CampaignDestinationSuppression_channel_check" CHECK ("channel" IN ('sms', 'email', 'voice', 'whatsapp')),
  CONSTRAINT "CampaignDestinationSuppression_reason_check" CHECK (length("reason") BETWEEN 1 AND 120)
);
CREATE UNIQUE INDEX "CampaignDestinationSuppression_tenantId_channel_destinationHash_key"
  ON "CampaignDestinationSuppression"("tenantId", "channel", "destinationHash");
CREATE INDEX "CampaignDestinationSuppression_tenantId_active_channel_idx"
  ON "CampaignDestinationSuppression"("tenantId", "active", "channel");

CREATE TABLE "CampaignProviderIntent" (
  "id" UUID NOT NULL,
  "tenantId" UUID NOT NULL,
  "campaignDeliveryId" UUID,
  "channel" TEXT NOT NULL,
  "destinationHash" TEXT NOT NULL,
  "purpose" TEXT NOT NULL,
  "contentHash" TEXT NOT NULL,
  "idempotencyKey" TEXT NOT NULL,
  "provider" TEXT NOT NULL,
  "state" TEXT NOT NULL DEFAULT 'CLAIMED',
  "providerMessageId" TEXT,
  "resultStatus" TEXT,
  "failureReason" TEXT,
  "claimedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "submittedAt" TIMESTAMP(3),
  "completedAt" TIMESTAMP(3),
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "CampaignProviderIntent_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "CampaignProviderIntent_hash_check" CHECK ("destinationHash" ~ '^[0-9a-f]{64}$' AND "contentHash" ~ '^[0-9a-f]{64}$'),
  CONSTRAINT "CampaignProviderIntent_channel_check" CHECK ("channel" IN ('sms', 'email', 'voice', 'whatsapp')),
  CONSTRAINT "CampaignProviderIntent_purpose_check" CHECK ("purpose" IN ('marketing_campaign', 'crm_manual', 'care_operations', 'portal_authentication')),
  CONSTRAINT "CampaignProviderIntent_state_check" CHECK ("state" IN ('CLAIMED', 'SUBMITTED', 'FAILED', 'SUPPRESSED', 'PENDING_PROVIDER')),
  CONSTRAINT "CampaignProviderIntent_bounded_check" CHECK (
    length("idempotencyKey") BETWEEN 1 AND 240
    AND length("provider") BETWEEN 1 AND 40
    AND ("providerMessageId" IS NULL OR length("providerMessageId") <= 240)
    AND ("resultStatus" IS NULL OR length("resultStatus") <= 40)
    AND ("failureReason" IS NULL OR length("failureReason") <= 500)
  )
);
CREATE UNIQUE INDEX "CampaignProviderIntent_tenantId_idempotencyKey_key"
  ON "CampaignProviderIntent"("tenantId", "idempotencyKey");
CREATE INDEX "CampaignProviderIntent_tenantId_channel_destinationHash_state_idx"
  ON "CampaignProviderIntent"("tenantId", "channel", "destinationHash", "state");
CREATE INDEX "CampaignProviderIntent_campaignDeliveryId_idx"
  ON "CampaignProviderIntent"("campaignDeliveryId");

-- Existing nullable identity uniqueness did not work as intended in PostgreSQL:
-- NULL values are distinct. Enforce exactly one identity and unique active rows.
ALTER TABLE "CommunicationConsent"
  ADD CONSTRAINT "CommunicationConsent_identity_xor_check"
  CHECK (num_nonnulls("patientId", "leadId") = 1) NOT VALID;
ALTER TABLE "CampaignSuppression"
  ADD CONSTRAINT "CampaignSuppression_identity_xor_check"
  CHECK (num_nonnulls("patientId", "leadId") = 1) NOT VALID;
ALTER TABLE "CampaignDelivery"
  ADD CONSTRAINT "CampaignDelivery_identity_xor_check"
  CHECK (num_nonnulls("patientId", "leadId") = 1) NOT VALID;
ALTER TABLE "CommunicationConsent" VALIDATE CONSTRAINT "CommunicationConsent_identity_xor_check";
ALTER TABLE "CampaignSuppression" VALIDATE CONSTRAINT "CampaignSuppression_identity_xor_check";
ALTER TABLE "CampaignDelivery" VALIDATE CONSTRAINT "CampaignDelivery_identity_xor_check";

CREATE UNIQUE INDEX "CommunicationConsent_active_patient_channel_key"
  ON "CommunicationConsent"("tenantId", "patientId", "channel") WHERE "patientId" IS NOT NULL;
CREATE UNIQUE INDEX "CommunicationConsent_active_lead_channel_key"
  ON "CommunicationConsent"("tenantId", "leadId", "channel") WHERE "leadId" IS NOT NULL;
CREATE UNIQUE INDEX "CampaignSuppression_active_patient_channel_key"
  ON "CampaignSuppression"("tenantId", "patientId", "channel") WHERE "active" AND "patientId" IS NOT NULL;
CREATE UNIQUE INDEX "CampaignSuppression_active_lead_channel_key"
  ON "CampaignSuppression"("tenantId", "leadId", "channel") WHERE "active" AND "leadId" IS NOT NULL;
CREATE UNIQUE INDEX "CampaignDelivery_campaign_patient_channel_key"
  ON "CampaignDelivery"("tenantId", "campaignId", "patientId", "channel") WHERE "patientId" IS NOT NULL;
CREATE UNIQUE INDEX "CampaignDelivery_campaign_lead_channel_key"
  ON "CampaignDelivery"("tenantId", "campaignId", "leadId", "channel") WHERE "leadId" IS NOT NULL;

ALTER TABLE "CampaignProviderIngressMapping"
  ADD CONSTRAINT "CampaignProviderIngressMapping_tenantId_fkey"
  FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "CampaignInboundEvent"
  ADD CONSTRAINT "CampaignInboundEvent_tenantId_fkey"
  FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "CampaignInboundEvent"
  ADD CONSTRAINT "CampaignInboundEvent_mapping_fkey"
  FOREIGN KEY ("tenantId", "ingressMappingId") REFERENCES "CampaignProviderIngressMapping"("tenantId", "id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "CampaignDestinationSuppression"
  ADD CONSTRAINT "CampaignDestinationSuppression_tenantId_fkey"
  FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "CampaignDestinationSuppression"
  ADD CONSTRAINT "CampaignDestinationSuppression_sourceInboundEventId_fkey"
  FOREIGN KEY ("tenantId", "sourceInboundEventId") REFERENCES "CampaignInboundEvent"("tenantId", "id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "CampaignProviderIntent"
  ADD CONSTRAINT "CampaignProviderIntent_tenantId_fkey"
  FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "CampaignProviderIntent"
  ADD CONSTRAINT "CampaignProviderIntent_campaignDeliveryId_fkey"
  FOREIGN KEY ("tenantId", "campaignDeliveryId") REFERENCES "CampaignDelivery"("tenantId", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "CampaignDelivery" DROP CONSTRAINT "CampaignDelivery_campaignId_fkey";
ALTER TABLE "CampaignDelivery"
  ADD CONSTRAINT "CampaignDelivery_campaignId_fkey"
  FOREIGN KEY ("tenantId", "campaignId") REFERENCES "Campaign"("tenantId", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Tenant-safe identity and delivery ownership constraints.
ALTER TABLE "CommunicationConsent" DROP CONSTRAINT "CommunicationConsent_patientId_fkey";
ALTER TABLE "CommunicationConsent"
  ADD CONSTRAINT "CommunicationConsent_patientId_fkey"
  FOREIGN KEY ("tenantId", "patientId") REFERENCES "Patient"("tenantId", "id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "CommunicationConsent"
  ADD CONSTRAINT "CommunicationConsent_leadId_fkey"
  FOREIGN KEY ("tenantId", "leadId") REFERENCES "Lead"("tenantId", "id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "CampaignSuppression" DROP CONSTRAINT "CampaignSuppression_patientId_fkey";
ALTER TABLE "CampaignSuppression"
  ADD CONSTRAINT "CampaignSuppression_patientId_fkey"
  FOREIGN KEY ("tenantId", "patientId") REFERENCES "Patient"("tenantId", "id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "CampaignSuppression"
  ADD CONSTRAINT "CampaignSuppression_leadId_fkey"
  FOREIGN KEY ("tenantId", "leadId") REFERENCES "Lead"("tenantId", "id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "CampaignDelivery"
  ADD CONSTRAINT "CampaignDelivery_patientId_fkey"
  FOREIGN KEY ("tenantId", "patientId") REFERENCES "Patient"("tenantId", "id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "CampaignDelivery"
  ADD CONSTRAINT "CampaignDelivery_leadId_fkey"
  FOREIGN KEY ("tenantId", "leadId") REFERENCES "Lead"("tenantId", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Append-only at the database boundary. Tenant deletion is intentionally
-- blocked while inbound/provider evidence exists.
CREATE FUNCTION app_campaign_inbound_event_immutable()
RETURNS trigger LANGUAGE plpgsql
SECURITY DEFINER SET search_path = pg_catalog, public
AS $fn$
BEGIN
  RAISE EXCEPTION 'CampaignInboundEvent is immutable'
    USING ERRCODE = '55000';
END
$fn$;
REVOKE ALL ON FUNCTION app_campaign_inbound_event_immutable() FROM PUBLIC;
CREATE TRIGGER "CampaignInboundEvent_immutable"
BEFORE UPDATE OR DELETE ON "CampaignInboundEvent"
FOR EACH ROW EXECUTE FUNCTION app_campaign_inbound_event_immutable();

-- New tables are tenant-enforced. The SECURITY DEFINER resolver below is the
-- sole pre-context read and returns only tenant/resource UUIDs.
ALTER TABLE "CampaignProviderIngressMapping" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "CampaignProviderIngressMapping" FORCE ROW LEVEL SECURITY;
ALTER TABLE "CampaignInboundEvent" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "CampaignInboundEvent" FORCE ROW LEVEL SECURITY;
ALTER TABLE "CampaignDestinationSuppression" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "CampaignDestinationSuppression" FORCE ROW LEVEL SECURITY;
ALTER TABLE "CampaignProviderIntent" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "CampaignProviderIntent" FORCE ROW LEVEL SECURITY;

CREATE POLICY "CampaignProviderIngressMapping_tenant_isolation" ON "CampaignProviderIngressMapping"
  USING (app_rls_tenant_allowed("tenantId")) WITH CHECK (app_rls_tenant_allowed("tenantId"));
CREATE POLICY "CampaignInboundEvent_tenant_isolation" ON "CampaignInboundEvent"
  USING (app_rls_tenant_allowed("tenantId")) WITH CHECK (app_rls_tenant_allowed("tenantId"));
CREATE POLICY "CampaignDestinationSuppression_tenant_isolation" ON "CampaignDestinationSuppression"
  USING (app_rls_tenant_allowed("tenantId")) WITH CHECK (app_rls_tenant_allowed("tenantId"));
CREATE POLICY "CampaignProviderIntent_tenant_isolation" ON "CampaignProviderIntent"
  USING (app_rls_tenant_allowed("tenantId")) WITH CHECK (app_rls_tenant_allowed("tenantId"));

GRANT SELECT, INSERT, UPDATE ON TABLE "CampaignProviderIngressMapping" TO app_rls;
GRANT SELECT, INSERT ON TABLE "CampaignInboundEvent" TO app_rls;
GRANT SELECT, INSERT, UPDATE ON TABLE "CampaignDestinationSuppression" TO app_rls;
GRANT SELECT, INSERT, UPDATE ON TABLE "CampaignProviderIntent" TO app_rls;
GRANT SELECT, INSERT, UPDATE ON TABLE "CampaignDelivery" TO app_rls;

-- Exact active provider-account + destination resolver. lookup_value is a
-- digest calculated only after the event HMAC has been verified.
CREATE OR REPLACE FUNCTION app_resolve_ingress_tenant(kind text, lookup_value text)
RETURNS TABLE(tenant_id uuid, resource_id uuid)
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, public
SET row_security = off
AS $ingress$
BEGIN
  IF lookup_value IS NULL OR length(lookup_value)<3 THEN RETURN; END IF;
  IF kind='tenant_slug' THEN
    RETURN QUERY SELECT t.id,t.id FROM public."Tenant" t WHERE t.slug=lookup_value AND t.status='active' LIMIT 1;
  ELSIF kind='portal_token_hash' THEN
    RETURN QUERY SELECT p."tenantId",p.id FROM public."PatientPortalToken" p JOIN public."Tenant" t ON t.id=p."tenantId" AND t.status='active' WHERE p."tokenHash"=lookup_value AND p."usedAt" IS NULL AND p."expiresAt">statement_timestamp() LIMIT 1;
  ELSIF kind='refresh_token_hash' THEN
    RETURN QUERY SELECT u."tenantId",u.id FROM public."User" u JOIN public."Tenant" t ON t.id=u."tenantId" AND t.status='active' WHERE u."refreshTokenHash"=lookup_value AND u.active AND u."refreshTokenExpiresAt">statement_timestamp() LIMIT 1;
  ELSIF kind='password_reset_hash' THEN
    RETURN QUERY SELECT p."tenantId",p.id FROM public."PasswordResetToken" p JOIN public."Tenant" t ON t.id=p."tenantId" AND t.status='active' WHERE p."tokenHash"=lookup_value AND p."usedAt" IS NULL AND p."expiresAt">statement_timestamp() LIMIT 1;
  ELSIF kind='intake_token_hash' THEN
    RETURN QUERY SELECT p."tenantId",p.id FROM public."PatientIntakePacket" p JOIN public."Tenant" t ON t.id=p."tenantId" AND t.status='active' WHERE p."publicTokenHash"=lookup_value AND p."tokenExpiresAt">statement_timestamp() AND p.status NOT IN ('submitted','cancelled') LIMIT 1;
  ELSIF kind='payment_public_token' THEN
    RETURN QUERY SELECT p."tenantId",p.id FROM public."PaymentRequest" p JOIN public."Tenant" t ON t.id=p."tenantId" AND t.status='active' WHERE p."publicToken"::text=lookup_value AND (p."linkExpiresAt" IS NULL OR p."linkExpiresAt">statement_timestamp()) LIMIT 1;
  ELSIF kind='pilot_share_hash' THEN
    RETURN QUERY SELECT p."tenantId",p.id FROM public."PilotStatusShare" p JOIN public."Tenant" t ON t.id=p."tenantId" AND t.status='active' WHERE p."tokenHash"=lookup_value AND p."expiresAt">statement_timestamp() LIMIT 1;
  ELSIF kind='stripe_provider_reference' THEN
    RETURN QUERY WITH matches AS (SELECT p."tenantId",p.id FROM public."PaymentRequest" p JOIN public."Tenant" t ON t.id=p."tenantId" AND t.status='active' WHERE p."providerReference"=lookup_value) SELECT m."tenantId",m.id FROM matches m WHERE (SELECT count(*) FROM matches)=1 LIMIT 1;
  ELSIF kind='retell_call_id' THEN
    RETURN QUERY WITH matches AS (SELECT c."tenantId",c.id FROM public."ReceptionistCallLog" c JOIN public."Tenant" t ON t.id=c."tenantId" AND t.status='active' WHERE c."retellCallId"=lookup_value) SELECT m."tenantId",m.id FROM matches m WHERE (SELECT count(*) FROM matches)=1 LIMIT 1;
  ELSIF kind='retell_destination_phone' THEN
    RETURN QUERY WITH matches AS (SELECT c."tenantId",c.id FROM public."ReceptionistClinic" c JOIN public."Tenant" t ON t.id=c."tenantId" AND t.status='active' WHERE c.phone=lookup_value AND c.active) SELECT m."tenantId",m.id FROM matches m WHERE (SELECT count(*) FROM matches)=1 LIMIT 1;
  ELSIF kind='retell_provider_intent' THEN
    IF lookup_value !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN RETURN; END IF;
    RETURN QUERY
      SELECT i."tenantId",i.id
      FROM public."ReceptionistOutboundProviderIntent" i
      JOIN public."ReceptionistCallLog" c
        ON c."tenantId"=i."tenantId" AND c."outboundCampaignId"=i."outboundCampaignId" AND c.id=i."callLogId"
      JOIN public."Tenant" t ON t.id=i."tenantId" AND t.status='active'
      WHERE i.id=lookup_value::uuid AND i."boundaryVersion"=1
        AND c.outcome='IN_PROGRESS' AND c."endedAt" IS NULL
      LIMIT 1;
  ELSIF kind='campaign_provider_ingress' THEN
    RETURN QUERY
      SELECT m."tenantId",m.id
      FROM public."CampaignProviderIngressMapping" m
      JOIN public."Tenant" t ON t.id=m."tenantId" AND t.status='active'
      WHERE m."lookupKey"=lookup_value AND m.active
      LIMIT 1;
  ELSIF kind='campaign_provider_message' THEN
    RETURN QUERY WITH matches AS (SELECT c."tenantId",c.id FROM public."CampaignDelivery" c JOIN public."Tenant" t ON t.id=c."tenantId" AND t.status='active' WHERE c."providerMessageId"=lookup_value) SELECT m."tenantId",m.id FROM matches m WHERE (SELECT count(*) FROM matches)=1 LIMIT 1;
  ELSE RETURN;
  END IF;
END
$ingress$;
REVOKE ALL ON FUNCTION app_resolve_ingress_tenant(text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_resolve_ingress_tenant(text,text) TO app_rls;
-- Bind a human approval to the exact campaign content that may be submitted.
CREATE TABLE "CampaignConsentEvidenceEvent" (
  "id" UUID NOT NULL,
  "tenantId" UUID NOT NULL,
  "patientId" UUID,
  "leadId" UUID,
  "channel" TEXT NOT NULL,
  "purpose" TEXT NOT NULL,
  "granted" BOOLEAN NOT NULL,
  "policyVersion" TEXT,
  "disclosureTextHash" TEXT,
  "evidenceReference" TEXT,
  "captureMethod" TEXT NOT NULL,
  "source" TEXT NOT NULL,
  "actorUserId" UUID,
  "jurisdiction" TEXT,
  "occurredAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "expiresAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "CampaignConsentEvidenceEvent_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "CampaignConsentEvidenceEvent_identity_xor_check" CHECK (("patientId" IS NOT NULL) <> ("leadId" IS NOT NULL)),
  CONSTRAINT "CampaignConsentEvidenceEvent_bounded_check" CHECK (
    "channel" IN ('sms', 'email', 'whatsapp') AND "purpose" = 'MARKETING'
    AND length("captureMethod") BETWEEN 3 AND 40 AND length("source") BETWEEN 3 AND 40
    AND ("policyVersion" IS NULL OR length("policyVersion") BETWEEN 1 AND 100)
    AND ("evidenceReference" IS NULL OR length("evidenceReference") BETWEEN 3 AND 200)
    AND ("jurisdiction" IS NULL OR length("jurisdiction") BETWEEN 2 AND 100)
    AND ("disclosureTextHash" IS NULL OR "disclosureTextHash" ~ '^[0-9a-f]{64}$')
    AND (NOT "granted" OR (
      "policyVersion" IS NOT NULL AND "disclosureTextHash" IS NOT NULL
      AND "evidenceReference" IS NOT NULL AND "jurisdiction" IS NOT NULL
      AND "captureMethod" IN ('written', 'import_verified')
      AND "source" IN ('patient_written', 'verified_import')
      AND ("expiresAt" IS NULL OR "expiresAt" > "occurredAt")
    ))
  ),
  CONSTRAINT "CampaignConsentEvidenceEvent_tenant_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "CampaignConsentEvidenceEvent_patient_scope_fkey" FOREIGN KEY ("tenantId", "patientId") REFERENCES "Patient"("tenantId", "id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "CampaignConsentEvidenceEvent_lead_scope_fkey" FOREIGN KEY ("tenantId", "leadId") REFERENCES "Lead"("tenantId", "id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "CampaignConsentEvidenceEvent_actor_scope_fkey" FOREIGN KEY ("tenantId", "actorUserId") REFERENCES "User"("tenantId", "id") ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "CampaignConsentEvidenceEvent_tenantId_id_key" ON "CampaignConsentEvidenceEvent"("tenantId", "id");
CREATE INDEX "CampaignConsentEvidenceEvent_patient_lookup_idx" ON "CampaignConsentEvidenceEvent"("tenantId", "patientId", "channel", "purpose", "occurredAt" DESC);
CREATE INDEX "CampaignConsentEvidenceEvent_lead_lookup_idx" ON "CampaignConsentEvidenceEvent"("tenantId", "leadId", "channel", "purpose", "occurredAt" DESC);

ALTER TABLE "CampaignConsentEvidenceEvent" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "CampaignConsentEvidenceEvent" FORCE ROW LEVEL SECURITY;
CREATE POLICY "CampaignConsentEvidenceEvent_tenant_isolation" ON "CampaignConsentEvidenceEvent"
  USING (app_rls_tenant_allowed("tenantId")) WITH CHECK (app_rls_tenant_allowed("tenantId"));
GRANT SELECT, INSERT ON TABLE "CampaignConsentEvidenceEvent" TO app_rls;

CREATE FUNCTION app_campaign_consent_evidence_immutable()
RETURNS trigger LANGUAGE plpgsql
SECURITY DEFINER SET search_path = pg_catalog, public
AS $$
BEGIN
  RAISE EXCEPTION 'CampaignConsentEvidenceEvent is immutable' USING ERRCODE = '42501';
END $$;
REVOKE ALL ON FUNCTION app_campaign_consent_evidence_immutable() FROM PUBLIC;
CREATE TRIGGER "CampaignConsentEvidenceEvent_immutable"
BEFORE UPDATE OR DELETE ON "CampaignConsentEvidenceEvent"
FOR EACH ROW EXECUTE FUNCTION app_campaign_consent_evidence_immutable();

ALTER TABLE "Campaign"
  ADD COLUMN "contentRevision" INTEGER NOT NULL DEFAULT 1,
  ADD COLUMN "approvedRevision" INTEGER,
  ADD COLUMN "approvedContentHash" TEXT;

-- Legacy approvals were not bound to immutable content. Fail closed: retain
-- terminal history, but require every executable legacy CRM campaign to be
-- reviewed under the new revision-bound contract before any further send.
UPDATE "Campaign"
SET status = CASE
      WHEN status IN ('COMPLETED', 'CANCELLED', 'FAILED') THEN status
      ELSE 'APPROVAL_REQUIRED'::"CampaignStatus"
    END,
    "approvedByUserId" = NULL,
    "approvedAt" = NULL
WHERE "campaignType" IS NOT NULL
  AND ("approvedByUserId" IS NOT NULL OR "approvedAt" IS NOT NULL
       OR status IN ('SCHEDULED', 'ACTIVE', 'PAUSED'));

ALTER TABLE "Campaign"
  ADD CONSTRAINT "Campaign_contentRevision_positive_check"
    CHECK ("contentRevision" > 0),
  ADD CONSTRAINT "Campaign_approval_binding_check"
    CHECK (
      ("approvedByUserId" IS NULL AND "approvedAt" IS NULL AND "approvedRevision" IS NULL AND "approvedContentHash" IS NULL)
      OR
      ("approvedByUserId" IS NOT NULL AND "approvedAt" IS NOT NULL
       AND "approvedRevision" = "contentRevision"
       AND "approvedContentHash" ~ '^[0-9a-f]{64}$')
    );

CREATE OR REPLACE FUNCTION "enforce_crm_campaign_lifecycle"()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  -- The legacy analytics Campaign model is shared. Apply this state machine
  -- only to CRM campaigns, which are identified by campaignType.
  IF NEW."campaignType" IS NULL THEN
    RETURN NEW;
  END IF;

  IF TG_OP = 'UPDATE' THEN
    IF OLD.status IS DISTINCT FROM NEW.status AND NOT (
      (OLD.status = 'DRAFT' AND NEW.status IN ('APPROVAL_REQUIRED', 'CANCELLED')) OR
      (OLD.status = 'APPROVAL_REQUIRED' AND NEW.status IN ('SCHEDULED', 'CANCELLED')) OR
      (OLD.status = 'SCHEDULED' AND NEW.status IN ('ACTIVE', 'CANCELLED')) OR
      (OLD.status = 'ACTIVE' AND NEW.status IN ('PAUSED', 'COMPLETED', 'FAILED', 'CANCELLED')) OR
      (OLD.status = 'PAUSED' AND NEW.status IN ('ACTIVE', 'CANCELLED')) OR
      (OLD.status = 'FAILED' AND NEW.status = 'CANCELLED')
    ) THEN
      RAISE EXCEPTION 'invalid CRM campaign transition: % -> %', OLD.status, NEW.status USING ERRCODE = '23514';
    END IF;

    IF (
      OLD."campaignType" IS DISTINCT FROM NEW."campaignType" OR
      OLD."audienceType" IS DISTINCT FROM NEW."audienceType" OR
      OLD."campaignChannel" IS DISTINCT FROM NEW."campaignChannel" OR
      OLD."messageSubject" IS DISTINCT FROM NEW."messageSubject" OR
      OLD."messageTemplate" IS DISTINCT FROM NEW."messageTemplate" OR
      OLD."scheduledAt" IS DISTINCT FROM NEW."scheduledAt" OR
      OLD."quietHours" IS DISTINCT FROM NEW."quietHours"
    ) AND (
      NEW."contentRevision" <= OLD."contentRevision" OR
      NEW."approvedByUserId" IS NOT NULL OR NEW."approvedAt" IS NOT NULL OR
      NEW."approvedRevision" IS NOT NULL OR NEW."approvedContentHash" IS NOT NULL
    ) THEN
      RAISE EXCEPTION 'CRM campaign content mutation must advance revision and clear approval' USING ERRCODE = '23514';
    END IF;
  END IF;

  IF NEW.status IN ('SCHEDULED', 'ACTIVE', 'PAUSED', 'COMPLETED') AND (
    NEW."approvedByUserId" IS NULL OR NEW."approvedAt" IS NULL OR
    NEW."approvedRevision" IS DISTINCT FROM NEW."contentRevision" OR
    NEW."approvedContentHash" IS NULL
  ) THEN
    RAISE EXCEPTION 'CRM campaign executable state requires revision-bound approval' USING ERRCODE = '23514';
  END IF;

  RETURN NEW;
END;
$$;

CREATE TRIGGER "Campaign_crm_lifecycle_guard"
BEFORE INSERT OR UPDATE ON "Campaign"
FOR EACH ROW EXECUTE FUNCTION "enforce_crm_campaign_lifecycle"();
