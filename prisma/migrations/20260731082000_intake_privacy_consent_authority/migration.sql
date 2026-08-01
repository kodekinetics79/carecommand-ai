-- Public-token privacy, governed communication consent, and terminal lifecycle
-- authority follow-up. This migration is additive and intentionally preserves
-- every prior migration checksum.

ALTER TABLE "PatientConsentRecord"
  ADD COLUMN "purpose" TEXT,
  ADD COLUMN "jurisdiction" TEXT;

CREATE TEMP TABLE intake_communication_consent_legacy AS
SELECT id, "tenantId", status, "templateId", version, "contentHash"
FROM "PatientConsentRecord"
WHERE "consentType" IN ('communication_sms', 'communication_email', 'communication_voice')
  AND status = 'accepted'
  AND NOT (
    "templateId" = 'communication_choices:v1'
    AND version = 'v1'
    AND "contentHash" = '8a2ea1c6556fbadeb499028d97904c8edc95f3f1b4a3ef6c1505fdfc43772ca7'
    AND "consentTextSnapshot" = 'I understand each selected channel authorizes the clinic to contact me for healthcare operations, consent is not a condition of care, message or data rates may apply, I may opt out at any time, and these channels are not for emergencies.'
    AND purpose = 'healthcare_operations'
    AND jurisdiction = 'US'
    AND "acceptedAt" IS NOT NULL
    AND "revokedAt" IS NULL
  );

INSERT INTO "AuditEvent" (
  id, "tenantId", action, resource, "resourceId", "userAgent", metadata, "occurredAt"
)
SELECT gen_random_uuid(), b."tenantId", 'intake.migration.communication_consent_quarantined',
  'patientConsentRecord', b.id::text, 'intake-privacy-consent-migration',
  jsonb_build_object(
    'migration', '20260731082000_intake_privacy_consent_authority',
    'status', b.status, 'fromTemplateId', b."templateId",
    'fromVersion', b.version, 'fromContentHash', b."contentHash"
  ), statement_timestamp()
FROM intake_communication_consent_legacy b;

ALTER TABLE "PatientConsentRecord" DISABLE TRIGGER "PatientConsentRecord_final_guard";
ALTER TABLE "PatientConsentRecord" DISABLE TRIGGER "PatientConsentRecord_intake_immutable";

-- Never fabricate evidence that a legacy patient saw the new notice. An
-- unbound opt-in is quarantined so it cannot authorize outreach; a future
-- patient choice appends a new, fully governed record. Existing opt-outs stay
-- declined and therefore remain protective.
UPDATE "PatientConsentRecord" r
SET status = 'legacy_unverified'
FROM intake_communication_consent_legacy legacy
WHERE r.id = legacy.id;

ALTER TABLE "PatientConsentRecord" ENABLE TRIGGER "PatientConsentRecord_intake_immutable";
ALTER TABLE "PatientConsentRecord" ENABLE TRIGGER "PatientConsentRecord_final_guard";

ALTER TABLE "PatientConsentRecord"
  ADD CONSTRAINT "PatientConsentRecord_communication_evidence_check" CHECK (
    "consentType" NOT IN ('communication_sms', 'communication_email', 'communication_voice')
    OR status NOT IN ('accepted', 'declined')
    OR (status = 'accepted'
      AND
      "templateId" = 'communication_choices:v1'
      AND version = 'v1'
      AND "contentHash" = '8a2ea1c6556fbadeb499028d97904c8edc95f3f1b4a3ef6c1505fdfc43772ca7'
      AND "consentTextSnapshot" = 'I understand each selected channel authorizes the clinic to contact me for healthcare operations, consent is not a condition of care, message or data rates may apply, I may opt out at any time, and these channels are not for emergencies.'
      AND purpose = 'healthcare_operations'
      AND jurisdiction = 'US'
      AND "acceptedAt" IS NOT NULL AND "revokedAt" IS NULL
    )
    OR (status = 'declined' AND "acceptedAt" IS NULL AND "revokedAt" IS NOT NULL)
  ) NOT VALID;

DROP TABLE intake_communication_consent_legacy;

-- Re-evaluate exact target chains after 0810. A reviewed terminal decision is
-- authoritative over every mutable/submitted revision. In particular, a row
-- retired by 0800 can be reconstructed only when no approved/rejected packet
-- exists for that target; it can never be resurrected beside a final decision.
CREATE TEMP TABLE intake_terminal_authority_decisions AS
WITH target_rows AS (
  SELECT p.*,
    CASE WHEN p."appointmentId" IS NOT NULL THEN 'appointment'
         WHEN p."appointmentRequestId" IS NOT NULL THEN 'request'
         ELSE 'patient' END AS target_kind,
    coalesce(p."appointmentId", p."appointmentRequestId", p."patientId") AS target_id,
    coalesce((p.metadata->>'retiredByLifecycleMigration')::boolean, false) AS migration_retired,
    bool_or(p.status IN ('approved', 'rejected')) OVER (
      PARTITION BY p."tenantId",
        CASE WHEN p."appointmentId" IS NOT NULL THEN 'appointment'
             WHEN p."appointmentRequestId" IS NOT NULL THEN 'request' ELSE 'patient' END,
        coalesce(p."appointmentId", p."appointmentRequestId", p."patientId")
    ) AS has_terminal_authority
  FROM "PatientIntakePacket" p
  WHERE coalesce(p."appointmentId", p."appointmentRequestId", p."patientId") IS NOT NULL
), candidates AS (
  SELECT r.*,
    CASE
      WHEN r.migration_retired AND r.has_terminal_authority THEN 'cancelled'
      WHEN r.migration_retired AND r."submittedAt" IS NOT NULL
        THEN CASE WHEN r."reviewedAt" IS NOT NULL THEN 'needs_review' ELSE 'submitted' END
      WHEN r.migration_retired AND r."startedAt" IS NOT NULL THEN 'in_progress'
      WHEN r.migration_retired THEN 'draft'
      ELSE r.status
    END AS effective_status
  FROM target_rows r
), ranked AS (
  SELECT c.*,
    count(*) OVER (PARTITION BY "tenantId", target_kind, target_id) AS candidate_count,
    row_number() OVER (
      PARTITION BY "tenantId", target_kind, target_id
      ORDER BY CASE effective_status
        WHEN 'approved' THEN 90 WHEN 'rejected' THEN 90
        WHEN 'needs_review' THEN 80 WHEN 'submitted' THEN 70
        WHEN 'in_progress' THEN 60 WHEN 'sent' THEN 50 WHEN 'draft' THEN 40
        WHEN 'expired' THEN 20 WHEN 'cancelled' THEN 10 ELSE 0 END DESC,
        "reviewedAt" DESC NULLS LAST, "submittedAt" DESC NULLS LAST,
        "updatedAt" DESC, "createdAt" DESC, id DESC
    ) AS authority_rank
  FROM candidates c
)
SELECT *, CASE WHEN authority_rank = 1 THEN effective_status ELSE 'cancelled' END AS decided_status
FROM ranked WHERE candidate_count > 1;

INSERT INTO "AuditEvent" (
  id, "tenantId", action, resource, "resourceId", "userAgent", metadata, "occurredAt"
)
SELECT gen_random_uuid(), d."tenantId", 'intake.migration.terminal_authority_corrected',
  'patientIntake', d.id::text, 'intake-privacy-consent-migration',
  jsonb_build_object(
    'migration', '20260731082000_intake_privacy_consent_authority',
    'fromStatus', d.status, 'toStatus', d.decided_status,
    'effectiveStatus', d.effective_status, 'authorityRank', d.authority_rank,
    'targetKind', d.target_kind, 'terminalAuthorityPresent', d.has_terminal_authority,
    'migrationRetired', d.migration_retired
  ), statement_timestamp()
FROM intake_terminal_authority_decisions d
WHERE d.status IS DISTINCT FROM d.decided_status;

ALTER TABLE "PatientIntakePacket" DISABLE TRIGGER "PatientIntakePacket_transition_guard";

UPDATE "PatientIntakePacket" p
SET status = 'cancelled', "publicTokenHash" = NULL, "tokenExpiresAt" = NULL,
    metadata = coalesce(p.metadata, '{}'::jsonb)
      || jsonb_build_object(
        'retiredByTerminalAuthority', d.has_terminal_authority,
        'retiredByAuthorityCorrection', true
      )
FROM intake_terminal_authority_decisions d
WHERE p.id = d.id AND d.authority_rank > 1 AND p.status IS DISTINCT FROM 'cancelled';

UPDATE "PatientIntakePacket" p
SET status = d.effective_status,
    metadata = coalesce(p.metadata, '{}'::jsonb)
      || '{"preservedByTerminalAuthority":true}'::jsonb
FROM intake_terminal_authority_decisions d
WHERE p.id = d.id AND d.authority_rank = 1
  AND p.status IS DISTINCT FROM d.effective_status;

ALTER TABLE "PatientIntakePacket" ENABLE TRIGGER "PatientIntakePacket_transition_guard";

DROP TABLE intake_terminal_authority_decisions;
