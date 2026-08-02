import { spawnSync } from 'node:child_process';

import { TENANT_INTEGRITY_MANIFEST } from '../modules/platform/prismaDriftGuard';

const result = spawnSync(
  process.platform === 'win32' ? 'npx.cmd' : 'npx',
  ['prisma', 'migrate', 'diff', '--from-config-datasource', '--to-schema', 'prisma/schema.prisma', '--script'],
  { encoding: 'utf8' },
);

if (result.status !== 0) {
  process.stderr.write(result.stderr);
  throw new Error(`Prisma migrate diff failed with exit code ${result.status ?? 'unknown'}.`);
}

const statements = result.stdout
  .split('\n')
  .filter((line) => !line.trimStart().startsWith('--'))
  .join('\n')
  .split(';')
  .map((statement) => statement.trim())
  .filter(Boolean);

const foreignKeys = new Set<string>();
const indexes = new Set<string>();
const unexpected: string[] = [];

// PartnerReport legacy repair uses append-only, access-revoked provenance
// tables and a deliberately named tenant-scoped reviewer constraint. Prisma
// cannot model the preflight artifacts, but the migration-upgrade verifier
// validates their schema, privileges, hashes, and lifecycle behavior. Keep this
// allowlist exact so similarly named or newly introduced objects still fail.
const PARTNER_REPORT_MIGRATION_ONLY_STATEMENTS = new Set([
  'ALTER TABLE "_carecommand_partner_report_legacy_capture_v2" DROP CONSTRAINT "_carecommand_partner_report_legacy_capture_v2_runId_fkey"',
  'DROP TABLE "_carecommand_partner_report_legacy_capture"',
  'DROP TABLE "_carecommand_partner_report_legacy_capture_v2"',
  'DROP TABLE "_carecommand_partner_report_preflight_run"',
  'DROP TABLE "_carecommand_partner_report_preflight_run_v2"',
  'ALTER TABLE "PartnerReport" RENAME CONSTRAINT "PartnerReport_reviewedByUser_fkey" TO "PartnerReport_tenantId_reviewedByUserId_fkey"',
]);

// Compliance workflow integrity adds tenant-consistent composite references,
// their supporting unique indexes, and a cursor-pagination index. Prisma does
// not model these migration-owned objects, so allow only their exact names.
const COMPLIANCE_MIGRATION_ONLY_STATEMENTS = new Set([
  'ALTER TABLE "ComplianceControl" DROP CONSTRAINT "ComplianceControl_tenantId_frameworkId_fkey"',
  'ALTER TABLE "ComplianceControlEvidence" DROP CONSTRAINT "ComplianceControlEvidence_tenantId_controlId_fkey"',
  'ALTER TABLE "ComplianceControlEvidence" DROP CONSTRAINT "ComplianceControlEvidence_tenantId_evidenceId_fkey"',
  'ALTER TABLE "ComplianceEvidenceVersion" DROP CONSTRAINT "ComplianceEvidenceVersion_tenantId_evidenceId_fkey"',
  'ALTER TABLE "ComplianceException" DROP CONSTRAINT "ComplianceException_tenantId_controlId_fkey"',
  'ALTER TABLE "ComplianceTask" DROP CONSTRAINT "ComplianceTask_tenantId_controlId_fkey"',
  'ALTER TABLE "ComplianceTask" DROP CONSTRAINT "ComplianceTask_tenantId_riskId_fkey"',
  'DROP INDEX "AuditEvent_tenantId_occurredAt_id_idx"',
  'DROP INDEX "ComplianceControl_tenantId_id_key"',
  'DROP INDEX "ComplianceEvidence_tenantId_id_key"',
  'DROP INDEX "ComplianceFramework_tenantId_id_key"',
  'DROP INDEX "ComplianceRisk_tenantId_id_key"',
]);

const RECEPTIONIST_DESTINATION_RECOVERY_STATEMENTS = new Set([
  'ALTER TABLE "_carecommand_receptionist_destination_backup_verification" DROP CONSTRAINT "cc_rec_destination_backup_binding_fkey"',
  'ALTER TABLE "_carecommand_receptionist_destination_invalid_repair_authority" DROP CONSTRAINT "cc_rec_destination_invalid_binding_fkey"',
  'ALTER TABLE "_carecommand_receptionist_destination_reconciliation_row" DROP CONSTRAINT "cc_rec_destination_row_run_fkey"',
  'DROP TABLE "_carecommand_receptionist_destination_backup_binding"',
  'DROP TABLE "_carecommand_receptionist_destination_backup_verification"',
  'DROP TABLE "_carecommand_receptionist_destination_invalid_repair_authority"',
  'DROP TABLE "_carecommand_receptionist_destination_reconciliation_row"',
  'DROP TABLE "_carecommand_receptionist_destination_reconciliation_run"',
]);

for (const statement of statements) {
  const foreignKey = statement.match(
    /^ALTER TABLE "[^"]+" DROP CONSTRAINT "(rls_fk_[0-9a-f]+)"$/,
  );
  if (foreignKey) {
    foreignKeys.add(foreignKey[1]);
    continue;
  }

  const index = statement.match(/^DROP INDEX "(rls_(?:ix|uq)_[0-9a-f]+)"$/);
  if (index) {
    indexes.add(index[1]);
    continue;
  }

  // Prisma cannot represent a partial unique index. This migration-owned
  // destination authority constraint is expected to appear as a drop in diff.
  if (statement === 'DROP INDEX "ReceptionistClinic_active_phone_unique"') continue;
  // Prisma cannot represent a partial expression index. This prevents two
  // active holds for the same call/artifact scope under concurrent operators.
  if (statement === 'DROP INDEX "ReceptionistCallLegalHold_active_typed_scope_key"') continue;
  if (statement === 'DROP INDEX "ReceptionistCallLegalHold_active_all_scope_key"') continue;
  // Prisma cannot represent expression-based canonical patient identity
  // indexes. They are migration-owned and verified by patient concurrency tests.
  if (statement === 'DROP INDEX "Patient_active_canonical_email_key"') continue;
  if (statement === 'DROP INDEX "Patient_active_canonical_phone_key"') continue;
  if (PARTNER_REPORT_MIGRATION_ONLY_STATEMENTS.has(statement)) continue;
  if (COMPLIANCE_MIGRATION_ONLY_STATEMENTS.has(statement)) continue;
  if (RECEPTIONIST_DESTINATION_RECOVERY_STATEMENTS.has(statement)) continue;
  // Prisma cannot represent the provider-mode predicate on this immutable
  // Stripe-reference authority constraint.
  if (statement === 'DROP INDEX "PaymentRequest_external_providerReference_key"') continue;

  // These four private migration preflight/capture tables are deliberately
  // absent from Prisma. They are sealed from the runtime role and retained as
  // immutable partner-report migration evidence.
  if (
    statement ===
      'ALTER TABLE "_carecommand_partner_report_legacy_capture_v2" DROP CONSTRAINT "_carecommand_partner_report_legacy_capture_v2_runId_fkey"' ||
    statement === 'DROP TABLE "_carecommand_partner_report_legacy_capture"' ||
    statement === 'DROP TABLE "_carecommand_partner_report_legacy_capture_v2"' ||
    statement === 'DROP TABLE "_carecommand_partner_report_preflight_run"' ||
    statement === 'DROP TABLE "_carecommand_partner_report_preflight_run_v2"'
  ) continue;

  // Prisma derives this equivalent name for the tenant-scoped review
  // relation. The physical FK and its columns/actions are verified by the
  // catalog integrity gate; this is a name-only difference.
  if (
    statement ===
    'ALTER TABLE "PartnerReport" RENAME CONSTRAINT "PartnerReport_reviewedByUser_fkey" TO "PartnerReport_tenantId_reviewedByUserId_fkey"'
  ) continue;

  unexpected.push(statement);
}

const expected = TENANT_INTEGRITY_MANIFEST;
if (foreignKeys.size !== expected.compositeForeignKeys) {
  unexpected.push(
    `managed composite FK count ${foreignKeys.size} != ${expected.compositeForeignKeys}`,
  );
}
if (indexes.size !== expected.prismaDiffManagedIndexes) {
  unexpected.push(
    `migration-only index diff count ${indexes.size} != ${expected.prismaDiffManagedIndexes}`,
  );
}

if (unexpected.length > 0) {
  console.error('Unexpected Prisma drift detected:');
  for (const item of unexpected) console.error(`- ${item}`);
  process.exitCode = 1;
} else {
  console.log(
    `Prisma drift guard PASS: only ${foreignKeys.size} migration-owned composite FKs and ${indexes.size} migration-owned indexes differ from the Prisma schema.`,
  );
}
