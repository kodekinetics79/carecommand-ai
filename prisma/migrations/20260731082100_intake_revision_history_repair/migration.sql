-- Repair only revision-history rows demonstrably changed by 0820. That
-- migration treated every packet for one target as competing authority, even
-- though approved/rejected revisions and their later correction revisions are
-- legitimate history. Raw public tokens are deliberately unrecoverable, so a
-- repaired mutable revision returns to draft and requires governed staff token
-- rotation instead of receiving a fabricated credential.

BEGIN;

CREATE TEMP TABLE intake_revision_history_repairs AS
WITH terminal_audits AS (
  SELECT DISTINCT ON (a."resourceId")
    a."tenantId",
    CASE WHEN a."resourceId" ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
      THEN a."resourceId"::uuid ELSE NULL END AS packet_id,
    a.metadata->>'fromStatus' AS from_status
  FROM "AuditEvent" a
  WHERE a.action = 'intake.migration.terminal_authority_corrected'
    AND a.metadata->>'migration' = '20260731082000_intake_privacy_consent_authority'
    AND a.metadata->>'toStatus' = 'cancelled'
    AND a."resourceId" ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
  ORDER BY a."resourceId", a."occurredAt" DESC, a.id DESC
), proven AS (
  SELECT p.id, p."tenantId", p.status AS current_status, a.from_status,
    CASE
      WHEN a.from_status IN ('approved', 'rejected') THEN 'terminal_history'
      WHEN a.from_status IN ('draft', 'sent', 'in_progress', 'submitted', 'needs_review')
        AND p."reopenedFromPacketId" IS NOT NULL
        AND NOT coalesce((p.metadata->>'retiredByLifecycleMigration')::boolean, false)
        AND EXISTS (
          SELECT 1 FROM "PatientIntakePacket" parent
          WHERE parent.id = p."reopenedFromPacketId"
            AND parent."tenantId" = p."tenantId"
            AND parent.revision < p.revision
            AND parent."appointmentId" IS NOT DISTINCT FROM p."appointmentId"
            AND parent."appointmentRequestId" IS NOT DISTINCT FROM p."appointmentRequestId"
            AND parent."patientId" IS NOT DISTINCT FROM p."patientId"
        )
        AND EXISTS (
          SELECT 1 FROM "AuditEvent" reopened
          WHERE reopened."tenantId" = p."tenantId"
            AND reopened.action = 'intake.packet.reopened'
            AND reopened."resourceId" = p.id::text
            AND reopened.metadata->>'priorPacketId' = p."reopenedFromPacketId"::text
        ) THEN 'reopened_correction'
      ELSE NULL
    END AS repair_kind
  FROM "PatientIntakePacket" p
  JOIN terminal_audits a ON a."tenantId" = p."tenantId" AND a.packet_id = p.id
  WHERE p.status = 'cancelled'
    AND coalesce((p.metadata->>'retiredByTerminalAuthority')::boolean, false)
    AND NOT coalesce((p.metadata->>'repairedByRevisionHistoryMigration')::boolean, false)
)
SELECT *, CASE
  WHEN repair_kind = 'reopened_correction'
    AND from_status IN ('draft', 'sent', 'in_progress') THEN 'draft'
  ELSE from_status
END AS restored_status
FROM proven
WHERE repair_kind IS NOT NULL;

INSERT INTO "AuditEvent" (
  id, "tenantId", action, resource, "resourceId", "userAgent", metadata, "occurredAt"
)
SELECT gen_random_uuid(), r."tenantId", 'intake.migration.revision_history_repaired',
  'patientIntake', r.id::text, 'intake-revision-history-repair',
  jsonb_build_object(
    'migration', '20260731082100_intake_revision_history_repair',
    'fromStatus', r.current_status, 'toStatus', r.restored_status,
    'pre0820Status', r.from_status, 'repairKind', r.repair_kind,
    'credentialRecovery', CASE
      WHEN r.repair_kind = 'reopened_correction'
        AND r.from_status IN ('draft', 'sent', 'in_progress')
        THEN 'staff_token_reissue_required'
      ELSE 'public_status_link_unrecoverable'
    END
  ), statement_timestamp()
FROM intake_revision_history_repairs r
WHERE NOT EXISTS (
  SELECT 1 FROM "AuditEvent" existing
  WHERE existing."tenantId" = r."tenantId"
    AND existing.action = 'intake.migration.revision_history_repaired'
    AND existing."resourceId" = r.id::text
    AND existing.metadata->>'migration' = '20260731082100_intake_revision_history_repair'
);

ALTER TABLE "PatientIntakePacket" DISABLE TRIGGER "PatientIntakePacket_transition_guard";

UPDATE "PatientIntakePacket" p
SET status = r.restored_status,
    metadata = coalesce(p.metadata, '{}'::jsonb) || jsonb_build_object(
      'repairedByRevisionHistoryMigration', true,
      'terminalAuthorityRetirementReversed', true,
      'pre0820Status', r.from_status,
      'secureLinkReissueRequired',
        r.repair_kind = 'reopened_correction'
          AND r.from_status IN ('draft', 'sent', 'in_progress'),
      'publicStatusLinkLost',
        r.repair_kind = 'terminal_history'
          OR r.from_status IN ('submitted', 'needs_review')
    )
FROM intake_revision_history_repairs r
WHERE p.id = r.id;

ALTER TABLE "PatientIntakePacket" ENABLE TRIGGER "PatientIntakePacket_transition_guard";

DROP TABLE intake_revision_history_repairs;

COMMIT;
