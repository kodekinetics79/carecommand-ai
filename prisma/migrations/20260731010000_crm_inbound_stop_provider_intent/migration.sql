-- CRM inbound STOP and provider-submission safety boundary.
-- Additive only: existing delivery/audit evidence is retained.

-- Handwritten Prisma migrations are not guaranteed an outer transaction.
-- Keep every catalog/data mutation atomic so a failed dirty-upgrade preflight
-- leaves the database exactly at schema 82 and can be repaired then retried.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '5min';

-- Only an unrecoverable catalog collision blocks the upgrade. Legacy data
-- defects are preserved and catalogued below; NOT VALID constraints and
-- new-write guards prevent them from being repeated without rewriting history.
-- This check intentionally runs before the first DDL statement.
DO $preflight$
BEGIN
  IF to_regclass('public."CampaignProviderIntent"') IS NOT NULL
     OR to_regclass('public."CampaignInboundEvent"') IS NOT NULL
     OR EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='Campaign' AND column_name='contentRevision')
  THEN
    RAISE EXCEPTION USING MESSAGE='CRM messaging catalog collision preflight failed',
      DETAIL='A schema-83 object already exists without migration history. Remove or reconcile the conflicting catalog object, then retry; no migration DDL was applied.';
  END IF;
END
$preflight$;

ALTER TABLE "CampaignDelivery"
  ADD COLUMN "destinationHash" TEXT,
  ADD COLUMN "contentHash" TEXT;
-- Replace legacy uniqueness indexes with the serialized new-write guard below.
-- This preserves any catalog-drift duplicates and permits non-key remediation
-- without forcing source-row deletion or consolidation.
DROP INDEX IF EXISTS "CommunicationConsent_tenantId_patientId_leadId_channel_key";
DROP INDEX IF EXISTS "CampaignDelivery_campaignId_patientId_leadId_channel_key";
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
  "patientId" UUID,
  "leadId" UUID,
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
  CONSTRAINT "CampaignProviderIntent_identity_check" CHECK (
    num_nonnulls("patientId","leadId") <= 1
    AND ("purpose" NOT IN ('marketing_campaign','crm_manual') OR num_nonnulls("patientId","leadId") = 1)
  ),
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

-- Append-only, non-PHI evidence of legacy rows that cannot be made compliant
-- without inventing identity/consent or deleting history. Source rows remain
-- untouched; these markers give operators an explicit remediation ledger.
CREATE TABLE "CampaignLegacyIntegrityEvent" (
  "id" UUID NOT NULL,
  "tenantId" UUID NOT NULL,
  "resourceType" TEXT NOT NULL,
  "resourceId" UUID NOT NULL,
  "issueCode" TEXT NOT NULL,
  "evidenceHash" TEXT NOT NULL,
  "observedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "CampaignLegacyIntegrityEvent_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "CampaignLegacyIntegrityEvent_bounded_check" CHECK (
    length("resourceType") BETWEEN 3 AND 80
    AND length("issueCode") BETWEEN 3 AND 80
    AND "evidenceHash" ~ '^[0-9a-f]{64}$'
  ),
  CONSTRAINT "CampaignLegacyIntegrityEvent_tenant_fkey"
    FOREIGN KEY ("tenantId") REFERENCES "Tenant"(id) ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "CampaignLegacyIntegrityEvent_resource_issue_key"
  ON "CampaignLegacyIntegrityEvent"("resourceType","resourceId","issueCode");
CREATE UNIQUE INDEX "CampaignLegacyIntegrityEvent_tenantId_id_key"
  ON "CampaignLegacyIntegrityEvent"("tenantId",id);
CREATE INDEX "CampaignLegacyIntegrityEvent_tenant_issue_idx"
  ON "CampaignLegacyIntegrityEvent"("tenantId","issueCode","observedAt" DESC);

-- Preserve the exact legacy human-approval evidence before the fail-closed
-- reset below.  The snapshot intentionally has no Campaign FK: a historical
-- approval remains readable even if an evidence-free draft is later removed.
CREATE TABLE "CampaignLegacyApprovalSnapshot" (
  "id" UUID NOT NULL,
  "tenantId" UUID NOT NULL,
  "campaignId" UUID NOT NULL,
  "priorStatus" TEXT NOT NULL,
  "priorApprovedByUserId" UUID,
  "priorApprovedAt" TIMESTAMP(3),
  "contentSnapshotHash" TEXT NOT NULL,
  "capturedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "CampaignLegacyApprovalSnapshot_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "CampaignLegacyApprovalSnapshot_bounded_check" CHECK (
    length("priorStatus") BETWEEN 2 AND 40
    AND "contentSnapshotHash" ~ '^[0-9a-f]{64}$'
  ),
  CONSTRAINT "CampaignLegacyApprovalSnapshot_tenant_fkey"
    FOREIGN KEY ("tenantId") REFERENCES "Tenant"(id) ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "CampaignLegacyApprovalSnapshot_campaignId_key"
  ON "CampaignLegacyApprovalSnapshot"("campaignId");
CREATE UNIQUE INDEX "CampaignLegacyApprovalSnapshot_tenantId_id_key"
  ON "CampaignLegacyApprovalSnapshot"("tenantId",id);
CREATE INDEX "CampaignLegacyApprovalSnapshot_tenant_captured_idx"
  ON "CampaignLegacyApprovalSnapshot"("tenantId","capturedAt" DESC);

INSERT INTO "CampaignLegacyApprovalSnapshot" (
  id,"tenantId","campaignId","priorStatus","priorApprovedByUserId","priorApprovedAt","contentSnapshotHash"
)
SELECT gen_random_uuid(), "tenantId", id, status::text, "approvedByUserId", "approvedAt",
  md5(jsonb_build_object(
    'campaignType',"campaignType", 'audienceType',"audienceType",
    'campaignChannel',"campaignChannel", 'messageSubject',"messageSubject",
    'messageTemplate',"messageTemplate", 'scheduledAt',"scheduledAt",
    'quietHours',"quietHours"
  )::text)
  || md5('legacy-campaign-approval:' || jsonb_build_object(
    'campaignType',"campaignType", 'audienceType',"audienceType",
    'campaignChannel',"campaignChannel", 'messageSubject',"messageSubject",
    'messageTemplate',"messageTemplate", 'scheduledAt',"scheduledAt",
    'quietHours',"quietHours"
  )::text)
FROM "Campaign"
WHERE "campaignType" IS NOT NULL
  AND ("approvedByUserId" IS NOT NULL OR "approvedAt" IS NOT NULL
       OR status IN ('SCHEDULED','ACTIVE','PAUSED','COMPLETED','CANCELLED','FAILED'))
ON CONFLICT ("campaignId") DO NOTHING;

WITH issues AS (
  SELECT "tenantId",'CommunicationConsent'::text AS resource_type,id AS resource_id,
    CASE WHEN num_nonnulls("patientId","leadId")=0 THEN 'identity_missing' ELSE 'identity_ambiguous' END AS issue_code
  FROM "CommunicationConsent" WHERE num_nonnulls("patientId","leadId")<>1
  UNION ALL
  SELECT "tenantId",'CampaignSuppression',id,
    CASE WHEN num_nonnulls("patientId","leadId")=0 THEN 'identity_missing' ELSE 'identity_ambiguous' END
  FROM "CampaignSuppression" WHERE num_nonnulls("patientId","leadId")<>1
  UNION ALL
  SELECT "tenantId",'CampaignDelivery',id,
    CASE WHEN num_nonnulls("patientId","leadId")=0 THEN 'identity_missing' ELSE 'identity_ambiguous' END
  FROM "CampaignDelivery" WHERE num_nonnulls("patientId","leadId")<>1
  UNION ALL
  SELECT row."tenantId",'CommunicationConsent',row.id,'tenant_reference_mismatch'
  FROM "CommunicationConsent" row
  LEFT JOIN "Patient" p ON p."tenantId"=row."tenantId" AND p.id=row."patientId"
  LEFT JOIN "Lead" l ON l."tenantId"=row."tenantId" AND l.id=row."leadId"
  WHERE (row."patientId" IS NOT NULL AND p.id IS NULL) OR (row."leadId" IS NOT NULL AND l.id IS NULL)
  UNION ALL
  SELECT row."tenantId",'CampaignSuppression',row.id,'tenant_reference_mismatch'
  FROM "CampaignSuppression" row
  LEFT JOIN "Patient" p ON p."tenantId"=row."tenantId" AND p.id=row."patientId"
  LEFT JOIN "Lead" l ON l."tenantId"=row."tenantId" AND l.id=row."leadId"
  WHERE (row."patientId" IS NOT NULL AND p.id IS NULL) OR (row."leadId" IS NOT NULL AND l.id IS NULL)
  UNION ALL
  SELECT row."tenantId",'CampaignDelivery',row.id,'tenant_reference_mismatch'
  FROM "CampaignDelivery" row
  LEFT JOIN "Campaign" c ON c."tenantId"=row."tenantId" AND c.id=row."campaignId"
  LEFT JOIN "Patient" p ON p."tenantId"=row."tenantId" AND p.id=row."patientId"
  LEFT JOIN "Lead" l ON l."tenantId"=row."tenantId" AND l.id=row."leadId"
  WHERE c.id IS NULL OR (row."patientId" IS NOT NULL AND p.id IS NULL) OR (row."leadId" IS NOT NULL AND l.id IS NULL)
  UNION ALL
  SELECT "tenantId",'Campaign',id,'legacy_approval_reset'
  FROM "Campaign" WHERE "campaignType" IS NOT NULL AND (
    "approvedByUserId" IS NOT NULL OR "approvedAt" IS NOT NULL OR status IN ('SCHEDULED','ACTIVE','PAUSED')
  )
), duplicate_rows AS (
  SELECT "tenantId",'CommunicationConsent'::text AS resource_type,id AS resource_id,'legacy_duplicate_key'::text AS issue_code,
    count(*) OVER (PARTITION BY "tenantId","patientId","leadId",channel) AS copies
  FROM "CommunicationConsent"
  UNION ALL
  SELECT "tenantId",'CampaignSuppression',id,'legacy_duplicate_key',
    count(*) OVER (PARTITION BY "tenantId","patientId","leadId",channel) AS copies
  FROM "CampaignSuppression" WHERE active
  UNION ALL
  SELECT "tenantId",'CampaignDelivery',id,'legacy_duplicate_key',
    count(*) OVER (PARTITION BY "tenantId","campaignId","patientId","leadId",channel) AS copies
  FROM "CampaignDelivery"
), all_issues AS (
  SELECT "tenantId",resource_type,resource_id,issue_code FROM issues
  UNION ALL
  SELECT "tenantId",resource_type,resource_id,issue_code FROM duplicate_rows WHERE copies>1
)
INSERT INTO "CampaignLegacyIntegrityEvent" (id,"tenantId","resourceType","resourceId","issueCode","evidenceHash")
SELECT gen_random_uuid(),"tenantId",resource_type,resource_id,issue_code,
  md5("tenantId"::text||':'||resource_type||':'||resource_id::text||':'||issue_code)
    || md5('crm-integrity:'||"tenantId"::text||':'||resource_type||':'||resource_id::text||':'||issue_code)
FROM all_issues
ON CONFLICT ("resourceType","resourceId","issueCode") DO NOTHING;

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

-- Preserve legacy duplicates while preventing every new duplicate. The guard
-- serializes on the logical key and only checks when a key/active field changes
-- (or on INSERT), so non-key remediation of an already duplicated legacy row
-- remains possible without deleting evidence.
CREATE FUNCTION app_campaign_identity_uniqueness_guard()
RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE lock_key text; duplicate_exists boolean;
BEGIN
  IF TG_OP='UPDATE' THEN
    -- Keep table-specific record fields in nested branches. PostgreSQL resolves
    -- NEW/OLD record fields before boolean short-circuiting, so a combined
    -- `TG_TABLE_NAME = ... AND NEW.active` expression breaks on tables that do
    -- not have that field.
    IF TG_TABLE_NAME='CommunicationConsent' THEN
      IF ROW(OLD."tenantId",OLD."patientId",OLD."leadId",OLD.channel) IS NOT DISTINCT FROM
         ROW(NEW."tenantId",NEW."patientId",NEW."leadId",NEW.channel) THEN RETURN NEW; END IF;
    ELSIF TG_TABLE_NAME='CampaignSuppression' THEN
      IF ROW(OLD."tenantId",OLD."patientId",OLD."leadId",OLD.channel,OLD.active) IS NOT DISTINCT FROM
         ROW(NEW."tenantId",NEW."patientId",NEW."leadId",NEW.channel,NEW.active) THEN RETURN NEW; END IF;
    ELSIF TG_TABLE_NAME='CampaignDelivery' THEN
      IF ROW(OLD."tenantId",OLD."campaignId",OLD."patientId",OLD."leadId",OLD.channel) IS NOT DISTINCT FROM
         ROW(NEW."tenantId",NEW."campaignId",NEW."patientId",NEW."leadId",NEW.channel) THEN RETURN NEW; END IF;
    END IF;
  END IF;
  IF TG_TABLE_NAME='CampaignSuppression' THEN
    IF NOT NEW.active THEN RETURN NEW; END IF;
  END IF;
  IF TG_TABLE_NAME='CampaignDelivery' THEN
    lock_key='crm-identity-unique:'||TG_TABLE_NAME||':'||NEW."tenantId"::text||':'
      ||NEW."campaignId"::text||':'||coalesce(NEW."patientId"::text,'')||':'
      ||coalesce(NEW."leadId"::text,'')||':'||NEW.channel;
  ELSE
    lock_key='crm-identity-unique:'||TG_TABLE_NAME||':'||NEW."tenantId"::text||':'
      ||coalesce(NEW."patientId"::text,'')||':'||coalesce(NEW."leadId"::text,'')||':'||NEW.channel;
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended(lock_key,0));
  IF TG_TABLE_NAME='CommunicationConsent' THEN
    SELECT EXISTS(SELECT 1 FROM "CommunicationConsent" row WHERE row.id<>NEW.id
      AND row."tenantId"=NEW."tenantId" AND row."patientId" IS NOT DISTINCT FROM NEW."patientId"
      AND row."leadId" IS NOT DISTINCT FROM NEW."leadId" AND row.channel=NEW.channel) INTO duplicate_exists;
  ELSIF TG_TABLE_NAME='CampaignSuppression' THEN
    SELECT EXISTS(SELECT 1 FROM "CampaignSuppression" row WHERE row.id<>NEW.id AND row.active
      AND row."tenantId"=NEW."tenantId" AND row."patientId" IS NOT DISTINCT FROM NEW."patientId"
      AND row."leadId" IS NOT DISTINCT FROM NEW."leadId" AND row.channel=NEW.channel) INTO duplicate_exists;
  ELSE
    SELECT EXISTS(SELECT 1 FROM "CampaignDelivery" row WHERE row.id<>NEW.id
      AND row."tenantId"=NEW."tenantId" AND row."campaignId"=NEW."campaignId"
      AND row."patientId" IS NOT DISTINCT FROM NEW."patientId"
      AND row."leadId" IS NOT DISTINCT FROM NEW."leadId" AND row.channel=NEW.channel) INTO duplicate_exists;
  END IF;
  IF duplicate_exists THEN RAISE EXCEPTION 'CRM identity key already exists' USING ERRCODE='23505'; END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION app_campaign_identity_uniqueness_guard() FROM PUBLIC;
CREATE TRIGGER "CommunicationConsent_new_write_uniqueness" BEFORE INSERT OR UPDATE ON "CommunicationConsent"
  FOR EACH ROW EXECUTE FUNCTION app_campaign_identity_uniqueness_guard();
CREATE TRIGGER "CampaignSuppression_new_write_uniqueness" BEFORE INSERT OR UPDATE ON "CampaignSuppression"
  FOR EACH ROW EXECUTE FUNCTION app_campaign_identity_uniqueness_guard();
CREATE TRIGGER "CampaignDelivery_new_write_uniqueness" BEFORE INSERT OR UPDATE ON "CampaignDelivery"
  FOR EACH ROW EXECUTE FUNCTION app_campaign_identity_uniqueness_guard();

-- Provider authorization is bound to the immutable recipient/destination,
-- rendered approved content, provider, and idempotency tuple. Delivery outcome
-- fields remain mutable for reconciliation and signed callbacks.
CREATE FUNCTION app_campaign_delivery_binding_guard()
RETURNS trigger LANGUAGE plpgsql
SECURITY DEFINER SET search_path = pg_catalog, public
AS $$
BEGIN
  IF ROW(OLD."tenantId",OLD."campaignId",OLD."patientId",OLD."leadId",OLD.channel,
         OLD."destinationHash",OLD."contentHash",OLD."idempotencyKey",OLD.provider)
     IS DISTINCT FROM
     ROW(NEW."tenantId",NEW."campaignId",NEW."patientId",NEW."leadId",NEW.channel,
         NEW."destinationHash",NEW."contentHash",NEW."idempotencyKey",NEW.provider) THEN
    RAISE EXCEPTION 'CampaignDelivery authorization binding is immutable' USING ERRCODE='42501';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION app_campaign_delivery_binding_guard() FROM PUBLIC;
CREATE TRIGGER "CampaignDelivery_binding_guard" BEFORE UPDATE ON "CampaignDelivery"
  FOR EACH ROW EXECUTE FUNCTION app_campaign_delivery_binding_guard();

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
ALTER TABLE "CampaignProviderIntent"
  ADD CONSTRAINT "CampaignProviderIntent_patient_scope_fkey"
  FOREIGN KEY ("tenantId", "patientId") REFERENCES "Patient"("tenantId", "id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "CampaignProviderIntent"
  ADD CONSTRAINT "CampaignProviderIntent_lead_scope_fkey"
  FOREIGN KEY ("tenantId", "leadId") REFERENCES "Lead"("tenantId", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "CampaignDelivery" DROP CONSTRAINT "CampaignDelivery_campaignId_fkey";
ALTER TABLE "CampaignDelivery"
  ADD CONSTRAINT "CampaignDelivery_campaignId_fkey"
  FOREIGN KEY ("tenantId", "campaignId") REFERENCES "Campaign"("tenantId", "id") ON DELETE CASCADE ON UPDATE CASCADE NOT VALID;

-- Tenant-safe identity and delivery ownership constraints.
ALTER TABLE "CommunicationConsent" DROP CONSTRAINT "CommunicationConsent_patientId_fkey";
ALTER TABLE "CommunicationConsent"
  ADD CONSTRAINT "CommunicationConsent_patientId_fkey"
  FOREIGN KEY ("tenantId", "patientId") REFERENCES "Patient"("tenantId", "id") ON DELETE CASCADE ON UPDATE CASCADE NOT VALID;
ALTER TABLE "CommunicationConsent"
  ADD CONSTRAINT "CommunicationConsent_leadId_fkey"
  FOREIGN KEY ("tenantId", "leadId") REFERENCES "Lead"("tenantId", "id") ON DELETE CASCADE ON UPDATE CASCADE NOT VALID;
ALTER TABLE "CampaignSuppression" DROP CONSTRAINT "CampaignSuppression_patientId_fkey";
ALTER TABLE "CampaignSuppression"
  ADD CONSTRAINT "CampaignSuppression_patientId_fkey"
  FOREIGN KEY ("tenantId", "patientId") REFERENCES "Patient"("tenantId", "id") ON DELETE CASCADE ON UPDATE CASCADE NOT VALID;
ALTER TABLE "CampaignSuppression"
  ADD CONSTRAINT "CampaignSuppression_leadId_fkey"
  FOREIGN KEY ("tenantId", "leadId") REFERENCES "Lead"("tenantId", "id") ON DELETE CASCADE ON UPDATE CASCADE NOT VALID;
ALTER TABLE "CampaignDelivery"
  ADD CONSTRAINT "CampaignDelivery_patientId_fkey"
  FOREIGN KEY ("tenantId", "patientId") REFERENCES "Patient"("tenantId", "id") ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;
ALTER TABLE "CampaignDelivery"
  ADD CONSTRAINT "CampaignDelivery_leadId_fkey"
  FOREIGN KEY ("tenantId", "leadId") REFERENCES "Lead"("tenantId", "id") ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;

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

CREATE FUNCTION app_campaign_provider_intent_guard()
RETURNS trigger LANGUAGE plpgsql
SECURITY DEFINER SET search_path = pg_catalog, public
AS $$
BEGIN
  IF TG_OP='DELETE' THEN
    RAISE EXCEPTION 'CampaignProviderIntent cannot be deleted' USING ERRCODE='42501';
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
  IF NEW.state='SUBMITTED' AND (NEW."providerMessageId" IS NULL OR NEW."submittedAt" IS NULL) THEN
    RAISE EXCEPTION 'SUBMITTED intent requires provider acceptance evidence' USING ERRCODE='23514';
  END IF;
  IF NEW.state IN ('FAILED','SUPPRESSED') AND NEW."completedAt" IS NULL THEN
    RAISE EXCEPTION 'terminal intent requires completedAt' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION app_campaign_provider_intent_guard() FROM PUBLIC;
CREATE TRIGGER "CampaignProviderIntent_binding_state_guard"
BEFORE UPDATE OR DELETE ON "CampaignProviderIntent"
FOR EACH ROW EXECUTE FUNCTION app_campaign_provider_intent_guard();

CREATE FUNCTION app_campaign_legacy_integrity_immutable()
RETURNS trigger LANGUAGE plpgsql
SECURITY DEFINER SET search_path = pg_catalog, public
AS $$ BEGIN RAISE EXCEPTION 'CampaignLegacyIntegrityEvent is immutable' USING ERRCODE='42501'; END $$;
REVOKE ALL ON FUNCTION app_campaign_legacy_integrity_immutable() FROM PUBLIC;
CREATE TRIGGER "CampaignLegacyIntegrityEvent_immutable"
BEFORE UPDATE OR DELETE ON "CampaignLegacyIntegrityEvent"
FOR EACH ROW EXECUTE FUNCTION app_campaign_legacy_integrity_immutable();

CREATE TRIGGER "CampaignLegacyApprovalSnapshot_immutable"
BEFORE UPDATE OR DELETE ON "CampaignLegacyApprovalSnapshot"
FOR EACH ROW EXECUTE FUNCTION app_campaign_legacy_integrity_immutable();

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
ALTER TABLE "CampaignLegacyIntegrityEvent" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "CampaignLegacyIntegrityEvent" FORCE ROW LEVEL SECURITY;
ALTER TABLE "CampaignLegacyApprovalSnapshot" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "CampaignLegacyApprovalSnapshot" FORCE ROW LEVEL SECURITY;

CREATE POLICY "CampaignProviderIngressMapping_select" ON "CampaignProviderIngressMapping" FOR SELECT TO app_rls USING (app_rls_tenant_allowed("tenantId"));
CREATE POLICY "CampaignProviderIngressMapping_insert" ON "CampaignProviderIngressMapping" FOR INSERT TO app_rls WITH CHECK (app_rls_tenant_allowed("tenantId"));
CREATE POLICY "CampaignProviderIngressMapping_update" ON "CampaignProviderIngressMapping" FOR UPDATE TO app_rls USING (app_rls_tenant_allowed("tenantId")) WITH CHECK (app_rls_tenant_allowed("tenantId"));
CREATE POLICY "CampaignInboundEvent_select" ON "CampaignInboundEvent" FOR SELECT TO app_rls USING (app_rls_tenant_allowed("tenantId"));
CREATE POLICY "CampaignInboundEvent_insert" ON "CampaignInboundEvent" FOR INSERT TO app_rls WITH CHECK (app_rls_tenant_allowed("tenantId"));
CREATE POLICY "CampaignDestinationSuppression_select" ON "CampaignDestinationSuppression" FOR SELECT TO app_rls USING (app_rls_tenant_allowed("tenantId"));
CREATE POLICY "CampaignDestinationSuppression_insert" ON "CampaignDestinationSuppression" FOR INSERT TO app_rls WITH CHECK (app_rls_tenant_allowed("tenantId"));
CREATE POLICY "CampaignDestinationSuppression_update" ON "CampaignDestinationSuppression" FOR UPDATE TO app_rls USING (app_rls_tenant_allowed("tenantId")) WITH CHECK (app_rls_tenant_allowed("tenantId"));
CREATE POLICY "CampaignProviderIntent_select" ON "CampaignProviderIntent" FOR SELECT TO app_rls USING (app_rls_tenant_allowed("tenantId"));
CREATE POLICY "CampaignProviderIntent_insert" ON "CampaignProviderIntent" FOR INSERT TO app_rls WITH CHECK (app_rls_tenant_allowed("tenantId"));
CREATE POLICY "CampaignProviderIntent_update" ON "CampaignProviderIntent" FOR UPDATE TO app_rls USING (app_rls_tenant_allowed("tenantId")) WITH CHECK (app_rls_tenant_allowed("tenantId"));
CREATE POLICY "CampaignLegacyIntegrityEvent_select" ON "CampaignLegacyIntegrityEvent" FOR SELECT TO app_rls USING (app_rls_tenant_allowed("tenantId"));
CREATE POLICY "CampaignLegacyApprovalSnapshot_select" ON "CampaignLegacyApprovalSnapshot" FOR SELECT TO app_rls USING (app_rls_tenant_allowed("tenantId"));

REVOKE ALL ON TABLE "CampaignProviderIngressMapping", "CampaignInboundEvent", "CampaignDestinationSuppression", "CampaignProviderIntent", "CampaignLegacyIntegrityEvent", "CampaignLegacyApprovalSnapshot" FROM PUBLIC, app_rls;
GRANT SELECT, INSERT, UPDATE ON TABLE "CampaignProviderIngressMapping" TO app_rls;
GRANT SELECT, INSERT ON TABLE "CampaignInboundEvent" TO app_rls;
GRANT SELECT, INSERT, UPDATE ON TABLE "CampaignDestinationSuppression" TO app_rls;
GRANT SELECT, INSERT, UPDATE ON TABLE "CampaignProviderIntent" TO app_rls;
GRANT SELECT, INSERT, UPDATE ON TABLE "CampaignDelivery" TO app_rls;
GRANT SELECT ON TABLE "CampaignLegacyIntegrityEvent", "CampaignLegacyApprovalSnapshot" TO app_rls;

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
    AND ("evidenceReference" IS NULL OR "evidenceReference" ~ '^(consent|import|document|form|record):[A-Za-z0-9_-]{8,160}$')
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
CREATE POLICY "CampaignConsentEvidenceEvent_select" ON "CampaignConsentEvidenceEvent" FOR SELECT TO app_rls USING (app_rls_tenant_allowed("tenantId"));
CREATE POLICY "CampaignConsentEvidenceEvent_insert" ON "CampaignConsentEvidenceEvent" FOR INSERT TO app_rls WITH CHECK (app_rls_tenant_allowed("tenantId"));
REVOKE ALL ON TABLE "CampaignConsentEvidenceEvent" FROM PUBLIC, app_rls;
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

COMMIT;
