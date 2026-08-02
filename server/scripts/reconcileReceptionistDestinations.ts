import 'dotenv/config';

import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { access, readFile, stat } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Pool, type PoolClient } from 'pg';

const TARGET_MIGRATION = '20260730143000_receptionist_configuration_integrity';
const RECEIPT_STANDARDIZATION_MIGRATION = '20260802020000_receptionist_destination_reconciliation_receipts';
const TARGET_MIGRATION_SHA256 = '37bb36418f1accb884ed70b22a0e86a35fd1a61867729167751ee1328e74fbe4';
const APPLY_ACK = 'DEACTIVATE_ALL_AMBIGUOUS_RECEPTIONIST_DESTINATIONS';
const PLAN_VERSION = 'receptionist-destination-reconciliation-plan-v1';
const RECEIPT_VERSION = 'receptionist-destination-reconciliation-receipt-v1';
const BACKUP_VERSION = 'carecommand-receptionist-source-bound-backup-v2';
const RUN_TABLE = '_carecommand_receptionist_destination_reconciliation_run';
const ROW_TABLE = '_carecommand_receptionist_destination_reconciliation_row';
const BINDING_TABLE = '_carecommand_receptionist_destination_backup_binding';
const BACKUP_TABLE = '_carecommand_receptionist_destination_backup_verification';
const AUTHORITY_TABLE = '_carecommand_receptionist_destination_invalid_repair_authority';
const BACKUP_VERIFY_ACK = 'CREATE_RESTORE_AND_VERIFY_EXACT_TARGET_BACKUP';
const BINDING_VERSION = 'receptionist-destination-backup-binding-v1';
const BACKUP_EVIDENCE_VERSION = 'receptionist-destination-backup-verification-v1';
const SHA256 = /^[0-9a-f]{64}$/;

type ClinicRow = { id: string; tenantId: string; phone: string; active: boolean };
type PlanRow = { clinicId: string; tenantId: string; canonicalPhoneSha256: string };
type PlanGroup = { canonicalPhoneSha256: string; rows: PlanRow[] };
type ReconciliationPlan = {
  version: typeof PLAN_VERSION;
  invalidRows: Array<{ clinicId: string; tenantId: string; sourcePhoneSha256: string }>;
  groups: PlanGroup[];
};
type BackupEvidence = {
  planSha256: string;
  bindingSha256: string;
  artifactSha256: string;
  targetDatabaseSha256: string;
  restoreDatabaseSha256: string;
  migrationAttemptSetSha256: string;
  invalidFixesSha256: string;
  hazardAttemptCount: number;
  planRowCount: number;
  verifiedAt: Date;
  expiresAt: Date;
  verificationReceiptSha256: string;
};
type BackupBinding = {
  planSha256: string;
  bindingSha256: string;
  nonceSha256: string;
  targetDatabaseSha256: string;
  migrationAttemptSetSha256: string;
  invalidFixesSha256: string;
  hazardAttemptCount: number;
  planRowCount: number;
  createdAt: Date;
  expiresAt: Date;
};
type InvalidRepairAuthority = {
  bindingSha256: string;
  clinicId: string;
  tenantId: string;
  sourcePhoneHmac: string;
  resultingPhoneHmac: string;
  priorActive: boolean;
  resultingActive: boolean;
  repairAuthorityHmac: string;
};
type InvalidFix = { clinicId: string; replacementE164: string };
type RunRow = {
  id: string;
  planSha256: string;
  backupMetadataSha256: string;
  backupArtifactSha256: string;
  collisionGroupCount: number;
  ambiguousRowCount: number;
  rowReceiptSetSha256: string;
  receiptSha256: string;
  completedAt: Date;
};
type ReceiptRow = {
  runId: string;
  clinicId: string;
  tenantId: string;
  canonicalPhoneSha256: string;
  priorActive: boolean;
  resultingActive: boolean;
  rowReceiptSha256: string;
};

class RecoveryControlError extends Error {}

function invariant(value: unknown, message: string): asserts value {
  if (!value) throw new RecoveryControlError(message);
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value as Record<string, unknown>)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, nested]) => [key, canonicalize(nested)]));
  }
  return value;
}

function canonicalJson(value: unknown): string {
  return JSON.stringify(canonicalize(value));
}

function sha256(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function evidenceKey(): string {
  const value = process.env.RECEPTIONIST_RECONCILIATION_EVIDENCE_KEY;
  const match = value?.match(/^v1\.([A-Za-z0-9_-]{43})$/);
  invariant(match, 'RECEPTIONIST_RECONCILIATION_EVIDENCE_KEY must be v1 plus canonical base64url for 32 random bytes');
  const decoded = Buffer.from(match[1]!, 'base64url');
  const frequencies = new Map<number,number>();
  for (const byte of decoded) frequencies.set(byte,(frequencies.get(byte) ?? 0) + 1);
  invariant(decoded.length === 32 && decoded.toString('base64url') === match[1]
    && frequencies.size >= 16 && Math.max(...frequencies.values()) <= 4,
  'RECEPTIONIST_RECONCILIATION_EVIDENCE_KEY fails canonical high-entropy validation');
  return value!;
}

function recoveryEvidenceHmac(domain: string, value: string): string {
  const key = evidenceKey();
  return createHmac('sha256', key).update(`carecommand.receptionist-destination:${domain}:v1\0`).update(value).digest('hex');
}

function phoneEvidenceHmac(value: string): string {
  return recoveryEvidenceHmac('phone', value);
}

function isCanonicalizableE164(phone: string): { valid: boolean; canonical: string } {
  const canonical = `+${phone.replace(/[^0-9]/g, '')}`;
  return {
    valid: /^\+[0-9][0-9().\s-]*$/.test(phone.trim()) && /^\+[1-9][0-9]{7,14}$/.test(canonical),
    canonical,
  };
}

function buildPlan(rows: ClinicRow[]): ReconciliationPlan {
  const invalidRows: ReconciliationPlan['invalidRows'] = [];
  const activeByCanonical = new Map<string, PlanRow[]>();
  for (const row of rows) {
    const normalized = isCanonicalizableE164(row.phone);
    if (!normalized.valid) {
      invalidRows.push({ clinicId: row.id, tenantId: row.tenantId, sourcePhoneSha256: phoneEvidenceHmac(row.phone) });
      continue;
    }
    if (!row.active) continue;
    const canonicalPhoneSha256 = phoneEvidenceHmac(normalized.canonical);
    const group = activeByCanonical.get(canonicalPhoneSha256) ?? [];
    group.push({ clinicId: row.id, tenantId: row.tenantId, canonicalPhoneSha256 });
    activeByCanonical.set(canonicalPhoneSha256, group);
  }
  invalidRows.sort((left, right) => left.clinicId.localeCompare(right.clinicId));
  const groups = [...activeByCanonical.entries()]
    .filter(([, group]) => group.length > 1)
    .map(([canonicalPhoneSha256, group]) => ({
      canonicalPhoneSha256,
      rows: group.sort((left, right) => left.clinicId.localeCompare(right.clinicId)),
    }))
    .sort((left, right) => left.canonicalPhoneSha256.localeCompare(right.canonicalPhoneSha256));
  return { version: PLAN_VERSION, invalidRows, groups };
}

function summarizePlan(plan: ReconciliationPlan) {
  return {
    invalidPhoneRows: plan.invalidRows.length,
    collisionGroups: plan.groups.length,
    ambiguousActiveRows: plan.groups.reduce((total, group) => total + group.rows.length, 0),
    planSha256: sha256(canonicalJson(plan)),
  };
}

async function readInvalidFixes(plan: ReconciliationPlan): Promise<{
  fixes: InvalidFix[];
  byId: Map<string, string>;
  invalidFixesSha256: string;
}> {
  const path = process.env.RECEPTIONIST_RECONCILIATION_INVALID_E164_FIXES_PATH;
  if (plan.invalidRows.length === 0) {
    invariant(!path, 'Invalid-E.164 fixes were supplied for a plan with no invalid rows');
    return { fixes: [], byId: new Map(), invalidFixesSha256: sha256(canonicalJson([])) };
  }
  invariant(path, 'A restricted invalid-E.164 repair file is required');
  const info = await stat(path);
  const getuid = process.getuid?.();
  invariant(info.isFile() && info.size > 1 && info.size <= 65_536
    && (info.mode & 0o077) === 0 && getuid !== undefined && info.uid === getuid,
  'Invalid-E.164 repair file must be owner-readable only (0600), owner-matched, regular, and bounded');
  let parsed: unknown;
  try { parsed = JSON.parse(await readFile(path, 'utf8')); } catch { throw new RecoveryControlError('Invalid-E.164 repair file is unreadable'); }
  invariant(Array.isArray(parsed) && parsed.length === plan.invalidRows.length && parsed.length <= 1_000,
    'Invalid-E.164 repair file does not cover the exact invalid plan');
  const fixes = parsed.map(value => {
    invariant(value && typeof value === 'object' && !Array.isArray(value)
      && canonicalJson(Object.keys(value as object).sort()) === canonicalJson(['clinicId','replacementE164']),
    'Invalid-E.164 repair entry has unexpected fields');
    const fix = value as Record<string, unknown>;
    invariant(typeof fix.clinicId === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(fix.clinicId)
      && typeof fix.replacementE164 === 'string' && /^\+[1-9][0-9]{7,14}$/.test(fix.replacementE164),
    'Invalid-E.164 repair entry is malformed');
    return { clinicId: fix.clinicId, replacementE164: fix.replacementE164 };
  }).sort((a,b) => a.clinicId.localeCompare(b.clinicId));
  const expectedIds = plan.invalidRows.map(row => row.clinicId).sort();
  invariant(canonicalJson(fixes.map(fix => fix.clinicId)) === canonicalJson(expectedIds)
    && new Set(fixes.map(fix => fix.replacementE164)).size === fixes.length,
  'Invalid-E.164 repair entries do not bind one unique replacement to every invalid row');
  const digestRows = fixes.map(fix => ({ clinicId: fix.clinicId, resultingPhoneHmac: phoneEvidenceHmac(fix.replacementE164) }));
  return { fixes, byId: new Map(fixes.map(fix => [fix.clinicId,fix.replacementE164])),
    invalidFixesSha256: sha256(canonicalJson(digestRows)) };
}

function sealInvalidRepairAuthority(row: Omit<InvalidRepairAuthority,'repairAuthorityHmac'>): InvalidRepairAuthority {
  const material = [row.bindingSha256,row.clinicId,row.tenantId,row.sourcePhoneHmac,row.resultingPhoneHmac,
    String(row.priorActive),String(row.resultingActive)].join('\0');
  return { ...row, repairAuthorityHmac: recoveryEvidenceHmac('invalid-authority', material) };
}

function rowReceiptPayload(runId: string, row: PlanRow) {
  return {
    version: RECEIPT_VERSION,
    runId,
    clinicId: row.clinicId,
    tenantId: row.tenantId,
    canonicalPhoneSha256: row.canonicalPhoneSha256,
    priorActive: true,
    resultingActive: false,
  };
}

function runReceiptPayload(input: {
  runId: string;
  planSha256: string;
  backupMetadataSha256: string;
  backupArtifactSha256: string;
  collisionGroupCount: number;
  ambiguousRowCount: number;
  rowReceiptSetSha256: string;
}) {
  return { version: RECEIPT_VERSION, ...input };
}

function backupBindingPayload(input: Omit<BackupBinding, 'bindingSha256'>) {
  return {
    version: BINDING_VERSION,
    ...input,
    createdAt: input.createdAt.toISOString(),
    expiresAt: input.expiresAt.toISOString(),
  };
}

function backupEvidencePayload(input: Omit<BackupEvidence, 'verificationReceiptSha256'>) {
  return {
    version: BACKUP_EVIDENCE_VERSION,
    ...input,
    verifiedAt: input.verifiedAt.toISOString(),
    expiresAt: input.expiresAt.toISOString(),
  };
}

async function tableExists(client: PoolClient, table: string): Promise<boolean> {
  const result = await client.query<{ present: boolean }>(
    `SELECT to_regclass($1) IS NOT NULL AS present`,
    [`public."${table}"`],
  );
  return result.rows[0]?.present === true;
}

async function loadClinicRows(client: PoolClient): Promise<ClinicRow[]> {
  if (!(await tableExists(client, 'ReceptionistClinic'))) return [];
  const result = await client.query<ClinicRow>(
    `SELECT id,"tenantId",phone,active FROM "ReceptionistClinic" ORDER BY id`,
  );
  return result.rows;
}

async function unresolvedFailedMigrationCount(client: PoolClient): Promise<number> {
  if (!(await tableExists(client, '_prisma_migrations'))) return 0;
  const result = await client.query<{ count: number }>(`
    SELECT count(*)::int AS count FROM "_prisma_migrations"
    WHERE migration_name=$1 AND finished_at IS NULL AND rolled_back_at IS NULL
  `, [TARGET_MIGRATION]);
  return result.rows[0]?.count ?? 0;
}

async function migrationHazardHistory(client: PoolClient): Promise<{
  hazardAttemptCount: number;
  migrationAttemptSetSha256: string;
}> {
  if (!(await tableExists(client, '_prisma_migrations'))) {
    return { hazardAttemptCount: 0, migrationAttemptSetSha256: sha256(canonicalJson([])) };
  }
  const result = await client.query<{
    id: string; checksum: string; startedAt: string; failureCode: string;
  }>(`
    SELECT id,checksum,
      coalesce(to_char(started_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),'') AS "startedAt",
      CASE WHEN logs LIKE '%receptionist_destination_invalid_e164%' THEN 'invalid_e164'
           WHEN logs LIKE '%receptionist_destination_duplicate_active%' THEN 'duplicate_active'
           ELSE '' END AS "failureCode"
    FROM "_prisma_migrations"
    WHERE migration_name=$1 AND (
      logs LIKE '%receptionist_destination_invalid_e164%'
      OR logs LIKE '%receptionist_destination_duplicate_active%'
    )
    ORDER BY started_at,id
  `, [TARGET_MIGRATION]);
  const attempts = result.rows.map(row => ({
    id: row.id, checksum: row.checksum, startedAt: row.startedAt, failureCode: row.failureCode,
  }));
  return { hazardAttemptCount: attempts.length, migrationAttemptSetSha256: sha256(canonicalJson(attempts)) };
}

async function databaseIdentitySha256(client: PoolClient): Promise<string> {
  const result = await client.query<{
    database: string; owner: string; sessionUser: string; serverAddress: string; serverPort: number;
  }>(`SELECT current_database() AS database,current_user AS owner,session_user AS "sessionUser",
    coalesce(inet_server_addr()::text,'local-socket') AS "serverAddress",inet_server_port() AS "serverPort"`);
  const identity = result.rows[0];
  invariant(identity, 'Could not resolve database recovery identity');
  return sha256(canonicalJson(identity));
}

async function assertTargetMigrationIntegrity(client: PoolClient): Promise<void> {
  const path = join(process.cwd(), 'prisma', 'migrations', TARGET_MIGRATION, 'migration.sql');
  const source = await readFile(path, 'utf8');
  invariant(sha256(source) === TARGET_MIGRATION_SHA256, 'Protected destination migration checksum changed');
  if (!(await tableExists(client, '_prisma_migrations'))) return;
  const attempts = await client.query<{ checksum: string }>(`
    SELECT checksum FROM "_prisma_migrations" WHERE migration_name=$1
  `, [TARGET_MIGRATION]);
  invariant(attempts.rows.every(row => row.checksum === TARGET_MIGRATION_SHA256),
    'Database destination migration checksum does not match the protected source');
}

async function assertMigrationPrincipal(client: PoolClient): Promise<void> {
  const configured = process.env.DATABASE_MIGRATION_PRINCIPAL;
  invariant(configured, 'DATABASE_MIGRATION_PRINCIPAL is required');
  invariant(!['app_rls', 'app_platform'].includes(configured), 'Runtime database principals cannot execute destination recovery');
  const identity = await client.query<{ currentUser: string; sessionUser: string }>(
    `SELECT current_user AS "currentUser", session_user AS "sessionUser"`,
  );
  invariant(identity.rows[0]?.currentUser === configured && identity.rows[0]?.sessionUser === configured,
    'DATABASE_MIGRATION_PRINCIPAL does not match the owner session');
  if (await tableExists(client, 'ReceptionistClinic')) {
    const ownership = await client.query<{ authorized: boolean }>(`
      SELECT c.relowner=current_user::regrole AS authorized
      FROM pg_class c WHERE c.oid='public."ReceptionistClinic"'::regclass
    `);
    invariant(ownership.rows[0]?.authorized === true,
      'DATABASE_MIGRATION_PRINCIPAL is not the exact owner of ReceptionistClinic');
  }
}

const RECEIPT_SCHEMA_SQL = `
CREATE EXTENSION IF NOT EXISTS pgcrypto;
CREATE TABLE IF NOT EXISTS "${RUN_TABLE}" (
  id uuid CONSTRAINT cc_rec_destination_run_pkey PRIMARY KEY,
  "planSha256" text NOT NULL CONSTRAINT cc_rec_destination_run_plan_key UNIQUE
    CONSTRAINT cc_rec_destination_run_plan_sha_check CHECK ("planSha256" ~ '^[0-9a-f]{64}$'),
  "backupMetadataSha256" text NOT NULL CONSTRAINT cc_rec_destination_run_metadata_sha_check CHECK ("backupMetadataSha256" ~ '^[0-9a-f]{64}$'),
  "backupArtifactSha256" text NOT NULL CONSTRAINT cc_rec_destination_run_artifact_sha_check CHECK ("backupArtifactSha256" ~ '^[0-9a-f]{64}$'),
  "collisionGroupCount" integer NOT NULL CONSTRAINT cc_rec_destination_run_group_count_check CHECK ("collisionGroupCount" >= 0),
  "ambiguousRowCount" integer NOT NULL CONSTRAINT cc_rec_destination_run_row_count_check CHECK ("ambiguousRowCount" > 0),
  "rowReceiptSetSha256" text NOT NULL CONSTRAINT cc_rec_destination_run_set_sha_check CHECK ("rowReceiptSetSha256" ~ '^[0-9a-f]{64}$'),
  "receiptSha256" text NOT NULL CONSTRAINT cc_rec_destination_run_receipt_sha_check CHECK ("receiptSha256" ~ '^[0-9a-f]{64}$'),
  "completedAt" timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE TABLE IF NOT EXISTS "${ROW_TABLE}" (
  "runId" uuid NOT NULL CONSTRAINT cc_rec_destination_row_run_fkey
    REFERENCES "${RUN_TABLE}"(id) ON DELETE RESTRICT,
  "clinicId" uuid NOT NULL,
  "tenantId" uuid NOT NULL,
  "canonicalPhoneSha256" text NOT NULL CONSTRAINT cc_rec_destination_row_phone_sha_check CHECK ("canonicalPhoneSha256" ~ '^[0-9a-f]{64}$'),
  "priorActive" boolean NOT NULL CONSTRAINT cc_rec_destination_row_prior_check CHECK ("priorActive"),
  "resultingActive" boolean NOT NULL CONSTRAINT cc_rec_destination_row_result_check CHECK (NOT "resultingActive"),
  "rowReceiptSha256" text NOT NULL CONSTRAINT cc_rec_destination_row_receipt_sha_check CHECK ("rowReceiptSha256" ~ '^[0-9a-f]{64}$'),
  CONSTRAINT cc_rec_destination_row_pkey PRIMARY KEY ("runId","clinicId")
);
CREATE TABLE IF NOT EXISTS "${BINDING_TABLE}" (
  "planSha256" text NOT NULL CONSTRAINT cc_rec_destination_binding_plan_sha_check CHECK ("planSha256" ~ '^[0-9a-f]{64}$'),
  "bindingSha256" text CONSTRAINT cc_rec_destination_binding_pkey PRIMARY KEY
    CONSTRAINT cc_rec_destination_binding_receipt_sha_check CHECK ("bindingSha256" ~ '^[0-9a-f]{64}$'),
  "nonceSha256" text NOT NULL CONSTRAINT cc_rec_destination_binding_nonce_sha_check CHECK ("nonceSha256" ~ '^[0-9a-f]{64}$'),
  "targetDatabaseSha256" text NOT NULL CONSTRAINT cc_rec_destination_binding_database_sha_check CHECK ("targetDatabaseSha256" ~ '^[0-9a-f]{64}$'),
  "migrationAttemptSetSha256" text NOT NULL CONSTRAINT cc_rec_destination_binding_attempt_sha_check CHECK ("migrationAttemptSetSha256" ~ '^[0-9a-f]{64}$'),
  "invalidFixesSha256" text NOT NULL CONSTRAINT cc_rec_destination_binding_fixes_sha_check CHECK ("invalidFixesSha256" ~ '^[0-9a-f]{64}$'),
  "hazardAttemptCount" integer NOT NULL CONSTRAINT cc_rec_destination_binding_attempt_count_check CHECK ("hazardAttemptCount" > 0),
  "planRowCount" integer NOT NULL CONSTRAINT cc_rec_destination_binding_row_count_check CHECK ("planRowCount" > 0),
  "createdAt" timestamptz NOT NULL,
  "expiresAt" timestamptz NOT NULL,
  CONSTRAINT cc_rec_destination_binding_time_check CHECK ("expiresAt" > "createdAt" AND "expiresAt" <= "createdAt" + interval '2 hours')
);
CREATE TABLE IF NOT EXISTS "${BACKUP_TABLE}" (
  "planSha256" text NOT NULL CONSTRAINT cc_rec_destination_backup_plan_sha_check CHECK ("planSha256" ~ '^[0-9a-f]{64}$'),
  "bindingSha256" text CONSTRAINT cc_rec_destination_backup_pkey PRIMARY KEY
    CONSTRAINT cc_rec_destination_backup_binding_fkey REFERENCES "${BINDING_TABLE}"("bindingSha256") ON DELETE RESTRICT
    CONSTRAINT cc_rec_destination_backup_binding_sha_check CHECK ("bindingSha256" ~ '^[0-9a-f]{64}$'),
  "artifactSha256" text NOT NULL CONSTRAINT cc_rec_destination_backup_artifact_sha_check CHECK ("artifactSha256" ~ '^[0-9a-f]{64}$'),
  "targetDatabaseSha256" text NOT NULL CONSTRAINT cc_rec_destination_backup_target_sha_check CHECK ("targetDatabaseSha256" ~ '^[0-9a-f]{64}$'),
  "restoreDatabaseSha256" text NOT NULL CONSTRAINT cc_rec_destination_backup_restore_sha_check CHECK ("restoreDatabaseSha256" ~ '^[0-9a-f]{64}$'),
  "migrationAttemptSetSha256" text NOT NULL CONSTRAINT cc_rec_destination_backup_attempt_sha_check CHECK ("migrationAttemptSetSha256" ~ '^[0-9a-f]{64}$'),
  "invalidFixesSha256" text NOT NULL CONSTRAINT cc_rec_destination_backup_fixes_sha_check CHECK ("invalidFixesSha256" ~ '^[0-9a-f]{64}$'),
  "hazardAttemptCount" integer NOT NULL CONSTRAINT cc_rec_destination_backup_attempt_count_check CHECK ("hazardAttemptCount" > 0),
  "planRowCount" integer NOT NULL CONSTRAINT cc_rec_destination_backup_row_count_check CHECK ("planRowCount" > 0),
  "verifiedAt" timestamptz NOT NULL,
  "expiresAt" timestamptz NOT NULL,
  "verificationReceiptSha256" text NOT NULL CONSTRAINT cc_rec_destination_backup_receipt_sha_check CHECK ("verificationReceiptSha256" ~ '^[0-9a-f]{64}$'),
  CONSTRAINT cc_rec_destination_backup_time_check CHECK ("verifiedAt" <= "expiresAt")
);
CREATE TABLE IF NOT EXISTS "${AUTHORITY_TABLE}" (
  "bindingSha256" text NOT NULL CONSTRAINT cc_rec_destination_invalid_binding_fkey
    REFERENCES "${BINDING_TABLE}"("bindingSha256") ON DELETE RESTRICT,
  "clinicId" uuid NOT NULL,
  "tenantId" uuid NOT NULL,
  "sourcePhoneHmac" text NOT NULL CONSTRAINT cc_rec_destination_invalid_source_hmac_check CHECK ("sourcePhoneHmac" ~ '^[0-9a-f]{64}$'),
  "resultingPhoneHmac" text NOT NULL CONSTRAINT cc_rec_destination_invalid_result_hmac_check CHECK ("resultingPhoneHmac" ~ '^[0-9a-f]{64}$'),
  "priorActive" boolean NOT NULL,
  "resultingActive" boolean NOT NULL CONSTRAINT cc_rec_destination_invalid_inactive_check CHECK (NOT "resultingActive"),
  "repairAuthorityHmac" text NOT NULL CONSTRAINT cc_rec_destination_invalid_authority_hmac_check CHECK ("repairAuthorityHmac" ~ '^[0-9a-f]{64}$'),
  CONSTRAINT cc_rec_destination_invalid_pkey PRIMARY KEY ("bindingSha256","clinicId")
);
CREATE OR REPLACE FUNCTION app_reject_receptionist_destination_receipt_mutation()
RETURNS trigger LANGUAGE plpgsql AS $body$
BEGIN
  RAISE EXCEPTION 'receptionist_destination_reconciliation_receipt_is_immutable' USING ERRCODE='55000';
END
$body$;
DROP TRIGGER IF EXISTS trg_receptionist_destination_run_immutable ON "${RUN_TABLE}";
CREATE TRIGGER trg_receptionist_destination_run_immutable
  BEFORE UPDATE OR DELETE ON "${RUN_TABLE}" FOR EACH ROW
  EXECUTE FUNCTION app_reject_receptionist_destination_receipt_mutation();
DROP TRIGGER IF EXISTS trg_receptionist_destination_row_immutable ON "${ROW_TABLE}";
CREATE TRIGGER trg_receptionist_destination_row_immutable
  BEFORE UPDATE OR DELETE ON "${ROW_TABLE}" FOR EACH ROW
  EXECUTE FUNCTION app_reject_receptionist_destination_receipt_mutation();
DROP TRIGGER IF EXISTS trg_receptionist_destination_binding_immutable ON "${BINDING_TABLE}";
CREATE TRIGGER trg_receptionist_destination_binding_immutable
  BEFORE UPDATE OR DELETE ON "${BINDING_TABLE}" FOR EACH ROW
  EXECUTE FUNCTION app_reject_receptionist_destination_receipt_mutation();
DROP TRIGGER IF EXISTS trg_receptionist_destination_backup_immutable ON "${BACKUP_TABLE}";
CREATE TRIGGER trg_receptionist_destination_backup_immutable
  BEFORE UPDATE OR DELETE ON "${BACKUP_TABLE}" FOR EACH ROW
  EXECUTE FUNCTION app_reject_receptionist_destination_receipt_mutation();
DROP TRIGGER IF EXISTS trg_receptionist_destination_invalid_authority_immutable ON "${AUTHORITY_TABLE}";
CREATE TRIGGER trg_receptionist_destination_invalid_authority_immutable
  BEFORE UPDATE OR DELETE ON "${AUTHORITY_TABLE}" FOR EACH ROW
  EXECUTE FUNCTION app_reject_receptionist_destination_receipt_mutation();
REVOKE ALL ON TABLE "${RUN_TABLE}" FROM PUBLIC;
REVOKE ALL ON TABLE "${ROW_TABLE}" FROM PUBLIC;
REVOKE ALL ON TABLE "${BINDING_TABLE}" FROM PUBLIC;
REVOKE ALL ON TABLE "${BACKUP_TABLE}" FROM PUBLIC;
REVOKE ALL ON TABLE "${AUTHORITY_TABLE}" FROM PUBLIC;
REVOKE ALL ON FUNCTION app_reject_receptionist_destination_receipt_mutation() FROM PUBLIC;
DO $roles$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='app_rls') THEN
    EXECUTE 'REVOKE ALL ON TABLE "${RUN_TABLE}" FROM app_rls';
    EXECUTE 'REVOKE ALL ON TABLE "${ROW_TABLE}" FROM app_rls';
    EXECUTE 'REVOKE ALL ON TABLE "${BINDING_TABLE}" FROM app_rls';
    EXECUTE 'REVOKE ALL ON TABLE "${BACKUP_TABLE}" FROM app_rls';
    EXECUTE 'REVOKE ALL ON TABLE "${AUTHORITY_TABLE}" FROM app_rls';
    EXECUTE 'REVOKE ALL ON FUNCTION app_reject_receptionist_destination_receipt_mutation() FROM app_rls';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='app_platform') THEN
    EXECUTE 'REVOKE ALL ON TABLE "${RUN_TABLE}" FROM app_platform';
    EXECUTE 'REVOKE ALL ON TABLE "${ROW_TABLE}" FROM app_platform';
    EXECUTE 'REVOKE ALL ON TABLE "${BINDING_TABLE}" FROM app_platform';
    EXECUTE 'REVOKE ALL ON TABLE "${BACKUP_TABLE}" FROM app_platform';
    EXECUTE 'REVOKE ALL ON TABLE "${AUTHORITY_TABLE}" FROM app_platform';
    EXECUTE 'REVOKE ALL ON FUNCTION app_reject_receptionist_destination_receipt_mutation() FROM app_platform';
  END IF;
END
$roles$;
CREATE OR REPLACE FUNCTION app_guard_receptionist_destination_recovery_epoch()
RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog,public AS $guard$
DECLARE binding text; evidence_key text;
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM "_prisma_migrations" WHERE migration_name='${TARGET_MIGRATION}'
      AND (logs LIKE '%receptionist_destination_invalid_e164%' OR logs LIKE '%receptionist_destination_duplicate_active%')
  ) OR EXISTS (
    SELECT 1 FROM "_prisma_migrations" WHERE migration_name='${TARGET_MIGRATION}'
      AND finished_at IS NOT NULL AND rolled_back_at IS NULL
  ) THEN RETURN CASE WHEN TG_OP='DELETE' THEN OLD ELSE NEW END; END IF;
  IF TG_OP='UPDATE' AND to_jsonb(NEW)-'phone'=to_jsonb(OLD)-'phone'
     AND NEW.phone='+'||regexp_replace(OLD.phone,'[^0-9]','','g')
     AND NEW.phone ~ '^\\+[1-9][0-9]{7,14}$'
     AND EXISTS (SELECT 1 FROM "_prisma_migrations" WHERE migration_name='${TARGET_MIGRATION}'
       AND finished_at IS NULL AND rolled_back_at IS NULL AND logs IS NULL)
     AND EXISTS (SELECT 1 FROM "${RUN_TABLE}" r JOIN "${BACKUP_TABLE}" b ON b."planSha256"=r."planSha256"
       WHERE b."verificationReceiptSha256"=r."backupMetadataSha256"
         AND b."artifactSha256"=r."backupArtifactSha256"
         AND b."hazardAttemptCount"=(SELECT count(*) FROM "_prisma_migrations" WHERE migration_name='${TARGET_MIGRATION}'
           AND (logs LIKE '%receptionist_destination_invalid_e164%' OR logs LIKE '%receptionist_destination_duplicate_active%')))
  THEN RETURN NEW; END IF;
  binding := NULLIF(current_setting('app.receptionist_destination_recovery_binding',true),'');
  evidence_key := NULLIF(current_setting('app.receptionist_destination_recovery_evidence_key',true),'');
  IF TG_OP='UPDATE' AND OLD.active AND NOT NEW.active AND NEW.phone=OLD.phone
     AND to_jsonb(NEW)-'active'-'updatedAt'=to_jsonb(OLD)-'active'-'updatedAt'
     AND binding IS NOT NULL AND EXISTS (
       SELECT 1 FROM "${BACKUP_TABLE}" b JOIN "${BINDING_TABLE}" x USING ("bindingSha256")
       WHERE b."bindingSha256"=binding AND b."planSha256"=x."planSha256"
         AND b."targetDatabaseSha256"=x."targetDatabaseSha256"
         AND b."migrationAttemptSetSha256"=x."migrationAttemptSetSha256"
         AND b."invalidFixesSha256"=x."invalidFixesSha256"
         AND b."hazardAttemptCount"=x."hazardAttemptCount" AND b."planRowCount"=x."planRowCount"
         AND b."expiresAt"=x."expiresAt" AND b."verifiedAt"<=clock_timestamp() AND b."expiresAt">=clock_timestamp()
         AND b."hazardAttemptCount"=(SELECT count(*) FROM "_prisma_migrations" WHERE migration_name='${TARGET_MIGRATION}'
           AND (logs LIKE '%receptionist_destination_invalid_e164%' OR logs LIKE '%receptionist_destination_duplicate_active%'))
     ) THEN RETURN NEW; END IF;
  IF TG_OP='UPDATE' AND binding IS NOT NULL AND evidence_key IS NOT NULL
     AND octet_length(evidence_key)>=32 AND NOT NEW.active
     AND NEW.phone ~ '^\\+[1-9][0-9]{7,14}$'
     AND to_jsonb(NEW)-'phone'-'active'-'updatedAt'=to_jsonb(OLD)-'phone'-'active'-'updatedAt'
     AND EXISTS (
       SELECT 1 FROM "${AUTHORITY_TABLE}" a
       JOIN "${BACKUP_TABLE}" b USING ("bindingSha256")
       JOIN "${BINDING_TABLE}" x USING ("bindingSha256")
       WHERE a."bindingSha256"=binding AND a."clinicId"=OLD.id AND a."tenantId"=OLD."tenantId"
         AND a."priorActive"=OLD.active AND NOT a."resultingActive"
         AND a."sourcePhoneHmac"=encode(hmac(convert_to('carecommand.receptionist-destination:phone:v1','UTF8')||decode('00','hex')||convert_to(OLD.phone,'UTF8'),convert_to(evidence_key,'UTF8'),'sha256'),'hex')
         AND a."resultingPhoneHmac"=encode(hmac(convert_to('carecommand.receptionist-destination:phone:v1','UTF8')||decode('00','hex')||convert_to(NEW.phone,'UTF8'),convert_to(evidence_key,'UTF8'),'sha256'),'hex')
         AND a."repairAuthorityHmac"=encode(hmac(convert_to('carecommand.receptionist-destination:invalid-authority:v1','UTF8')||decode('00','hex')
           ||convert_to(a."bindingSha256",'UTF8')||decode('00','hex')||convert_to(a."clinicId"::text,'UTF8')||decode('00','hex')
           ||convert_to(a."tenantId"::text,'UTF8')||decode('00','hex')||convert_to(a."sourcePhoneHmac",'UTF8')||decode('00','hex')
           ||convert_to(a."resultingPhoneHmac",'UTF8')||decode('00','hex')||convert_to(a."priorActive"::text,'UTF8')||decode('00','hex')
           ||convert_to(a."resultingActive"::text,'UTF8'),convert_to(evidence_key,'UTF8'),'sha256'),'hex')
         AND b."planSha256"=x."planSha256" AND b."targetDatabaseSha256"=x."targetDatabaseSha256"
         AND b."migrationAttemptSetSha256"=x."migrationAttemptSetSha256"
         AND b."invalidFixesSha256"=x."invalidFixesSha256"
         AND b."hazardAttemptCount"=x."hazardAttemptCount" AND b."planRowCount"=x."planRowCount"
         AND b."expiresAt"=x."expiresAt" AND b."verifiedAt"<=clock_timestamp() AND b."expiresAt">=clock_timestamp()
         AND b."hazardAttemptCount"=(SELECT count(*) FROM "_prisma_migrations" WHERE migration_name='${TARGET_MIGRATION}'
           AND (logs LIKE '%receptionist_destination_invalid_e164%' OR logs LIKE '%receptionist_destination_duplicate_active%'))
     ) THEN RETURN NEW; END IF;
  RAISE EXCEPTION 'receptionist_destination_recovery_epoch_active' USING ERRCODE='55000';
END
$guard$;
DROP TRIGGER IF EXISTS trg_receptionist_destination_recovery_epoch ON "ReceptionistClinic";
CREATE TRIGGER trg_receptionist_destination_recovery_epoch
  BEFORE INSERT OR UPDATE OF phone,active OR DELETE ON "ReceptionistClinic"
  FOR EACH ROW EXECUTE FUNCTION app_guard_receptionist_destination_recovery_epoch();
REVOKE ALL ON FUNCTION app_guard_receptionist_destination_recovery_epoch() FROM PUBLIC;
`;

const EXPECTED_RECEIPT_COLUMNS = {
  [RUN_TABLE]: [
    ['id', 'uuid', true, ''],
    ['planSha256', 'text', true, ''],
    ['backupMetadataSha256', 'text', true, ''],
    ['backupArtifactSha256', 'text', true, ''],
    ['collisionGroupCount', 'integer', true, ''],
    ['ambiguousRowCount', 'integer', true, ''],
    ['rowReceiptSetSha256', 'text', true, ''],
    ['receiptSha256', 'text', true, ''],
    ['completedAt', 'timestamp with time zone', true, 'clock_timestamp()'],
  ],
  [ROW_TABLE]: [
    ['runId', 'uuid', true, ''],
    ['clinicId', 'uuid', true, ''],
    ['tenantId', 'uuid', true, ''],
    ['canonicalPhoneSha256', 'text', true, ''],
    ['priorActive', 'boolean', true, ''],
    ['resultingActive', 'boolean', true, ''],
    ['rowReceiptSha256', 'text', true, ''],
  ],
  [BINDING_TABLE]: [
    ['planSha256', 'text', true, ''], ['bindingSha256', 'text', true, ''],
    ['nonceSha256', 'text', true, ''], ['targetDatabaseSha256', 'text', true, ''],
    ['migrationAttemptSetSha256', 'text', true, ''], ['invalidFixesSha256', 'text', true, ''],
    ['hazardAttemptCount', 'integer', true, ''],
    ['planRowCount', 'integer', true, ''], ['createdAt', 'timestamp with time zone', true, ''],
    ['expiresAt', 'timestamp with time zone', true, ''],
  ],
  [BACKUP_TABLE]: [
    ['planSha256', 'text', true, ''], ['bindingSha256', 'text', true, ''],
    ['artifactSha256', 'text', true, ''], ['targetDatabaseSha256', 'text', true, ''],
    ['restoreDatabaseSha256', 'text', true, ''], ['migrationAttemptSetSha256', 'text', true, ''],
    ['invalidFixesSha256', 'text', true, ''], ['hazardAttemptCount', 'integer', true, ''], ['planRowCount', 'integer', true, ''],
    ['verifiedAt', 'timestamp with time zone', true, ''], ['expiresAt', 'timestamp with time zone', true, ''],
    ['verificationReceiptSha256', 'text', true, ''],
  ],
  [AUTHORITY_TABLE]: [
    ['bindingSha256', 'text', true, ''], ['clinicId', 'uuid', true, ''], ['tenantId', 'uuid', true, ''],
    ['sourcePhoneHmac', 'text', true, ''], ['resultingPhoneHmac', 'text', true, ''],
    ['priorActive', 'boolean', true, ''], ['resultingActive', 'boolean', true, ''],
    ['repairAuthorityHmac', 'text', true, ''],
  ],
} as const;

const EXPECTED_RECEIPT_CONSTRAINTS = new Map<string, [string, string]>([
  ['cc_rec_destination_run_pkey', ['p', 'PRIMARY KEY (id)']],
  ['cc_rec_destination_run_plan_key', ['u', 'UNIQUE ("planSha256")']],
  ['cc_rec_destination_run_plan_sha_check', ['c', 'CHECK ("planSha256" ~ \'^[0-9a-f]{64}$\'::text)']],
  ['cc_rec_destination_run_metadata_sha_check', ['c', 'CHECK ("backupMetadataSha256" ~ \'^[0-9a-f]{64}$\'::text)']],
  ['cc_rec_destination_run_artifact_sha_check', ['c', 'CHECK ("backupArtifactSha256" ~ \'^[0-9a-f]{64}$\'::text)']],
  ['cc_rec_destination_run_group_count_check', ['c', 'CHECK ("collisionGroupCount" >= 0)']],
  ['cc_rec_destination_run_row_count_check', ['c', 'CHECK ("ambiguousRowCount" > 0)']],
  ['cc_rec_destination_run_set_sha_check', ['c', 'CHECK ("rowReceiptSetSha256" ~ \'^[0-9a-f]{64}$\'::text)']],
  ['cc_rec_destination_run_receipt_sha_check', ['c', 'CHECK ("receiptSha256" ~ \'^[0-9a-f]{64}$\'::text)']],
  ['cc_rec_destination_row_run_fkey', ['f', `FOREIGN KEY ("runId") REFERENCES ${RUN_TABLE}(id) ON DELETE RESTRICT`]],
  ['cc_rec_destination_row_phone_sha_check', ['c', 'CHECK ("canonicalPhoneSha256" ~ \'^[0-9a-f]{64}$\'::text)']],
  ['cc_rec_destination_row_prior_check', ['c', 'CHECK ("priorActive")']],
  ['cc_rec_destination_row_result_check', ['c', 'CHECK (NOT "resultingActive")']],
  ['cc_rec_destination_row_receipt_sha_check', ['c', 'CHECK ("rowReceiptSha256" ~ \'^[0-9a-f]{64}$\'::text)']],
  ['cc_rec_destination_row_pkey', ['p', 'PRIMARY KEY ("runId", "clinicId")']],
  ['cc_rec_destination_binding_pkey', ['p', 'PRIMARY KEY ("bindingSha256")']],
  ['cc_rec_destination_binding_plan_sha_check', ['c', 'CHECK ("planSha256" ~ \'^[0-9a-f]{64}$\'::text)']],
  ['cc_rec_destination_binding_receipt_sha_check', ['c', 'CHECK ("bindingSha256" ~ \'^[0-9a-f]{64}$\'::text)']],
  ['cc_rec_destination_binding_nonce_sha_check', ['c', 'CHECK ("nonceSha256" ~ \'^[0-9a-f]{64}$\'::text)']],
  ['cc_rec_destination_binding_database_sha_check', ['c', 'CHECK ("targetDatabaseSha256" ~ \'^[0-9a-f]{64}$\'::text)']],
  ['cc_rec_destination_binding_attempt_sha_check', ['c', 'CHECK ("migrationAttemptSetSha256" ~ \'^[0-9a-f]{64}$\'::text)']],
  ['cc_rec_destination_binding_fixes_sha_check', ['c', 'CHECK ("invalidFixesSha256" ~ \'^[0-9a-f]{64}$\'::text)']],
  ['cc_rec_destination_binding_attempt_count_check', ['c', 'CHECK ("hazardAttemptCount" > 0)']],
  ['cc_rec_destination_binding_row_count_check', ['c', 'CHECK ("planRowCount" > 0)']],
  ['cc_rec_destination_binding_time_check', ['c', 'CHECK ("expiresAt" > "createdAt" AND "expiresAt" <= ("createdAt" + \'02:00:00\'::interval))']],
  ['cc_rec_destination_backup_pkey', ['p', 'PRIMARY KEY ("bindingSha256")']],
  ['cc_rec_destination_backup_plan_sha_check', ['c', 'CHECK ("planSha256" ~ \'^[0-9a-f]{64}$\'::text)']],
  ['cc_rec_destination_backup_binding_fkey', ['f', `FOREIGN KEY ("bindingSha256") REFERENCES ${BINDING_TABLE}("bindingSha256") ON DELETE RESTRICT`]],
  ['cc_rec_destination_backup_binding_sha_check', ['c', 'CHECK ("bindingSha256" ~ \'^[0-9a-f]{64}$\'::text)']],
  ['cc_rec_destination_backup_artifact_sha_check', ['c', 'CHECK ("artifactSha256" ~ \'^[0-9a-f]{64}$\'::text)']],
  ['cc_rec_destination_backup_target_sha_check', ['c', 'CHECK ("targetDatabaseSha256" ~ \'^[0-9a-f]{64}$\'::text)']],
  ['cc_rec_destination_backup_restore_sha_check', ['c', 'CHECK ("restoreDatabaseSha256" ~ \'^[0-9a-f]{64}$\'::text)']],
  ['cc_rec_destination_backup_attempt_sha_check', ['c', 'CHECK ("migrationAttemptSetSha256" ~ \'^[0-9a-f]{64}$\'::text)']],
  ['cc_rec_destination_backup_fixes_sha_check', ['c', 'CHECK ("invalidFixesSha256" ~ \'^[0-9a-f]{64}$\'::text)']],
  ['cc_rec_destination_backup_attempt_count_check', ['c', 'CHECK ("hazardAttemptCount" > 0)']],
  ['cc_rec_destination_backup_row_count_check', ['c', 'CHECK ("planRowCount" > 0)']],
  ['cc_rec_destination_backup_receipt_sha_check', ['c', 'CHECK ("verificationReceiptSha256" ~ \'^[0-9a-f]{64}$\'::text)']],
  ['cc_rec_destination_backup_time_check', ['c', 'CHECK ("verifiedAt" <= "expiresAt")']],
  ['cc_rec_destination_invalid_binding_fkey', ['f', `FOREIGN KEY ("bindingSha256") REFERENCES ${BINDING_TABLE}("bindingSha256") ON DELETE RESTRICT`]],
  ['cc_rec_destination_invalid_source_hmac_check', ['c', 'CHECK ("sourcePhoneHmac" ~ \'^[0-9a-f]{64}$\'::text)']],
  ['cc_rec_destination_invalid_result_hmac_check', ['c', 'CHECK ("resultingPhoneHmac" ~ \'^[0-9a-f]{64}$\'::text)']],
  ['cc_rec_destination_invalid_inactive_check', ['c', 'CHECK (NOT "resultingActive")']],
  ['cc_rec_destination_invalid_authority_hmac_check', ['c', 'CHECK ("repairAuthorityHmac" ~ \'^[0-9a-f]{64}$\'::text)']],
  ['cc_rec_destination_invalid_pkey', ['p', 'PRIMARY KEY ("bindingSha256", "clinicId")']],
]);

const RECEIPT_REGCLASSES = [`public."${RUN_TABLE}"`, `public."${ROW_TABLE}"`, `public."${BINDING_TABLE}"`,
  `public."${BACKUP_TABLE}"`, `public."${AUTHORITY_TABLE}"`];

async function assertReceiptSchema(client: PoolClient, allowAbsent: boolean): Promise<boolean> {
  const presence = await client.query<{ run: boolean; row: boolean; binding: boolean; backup: boolean; authority: boolean;
    fn: boolean; guardFn: boolean; epochTrigger: boolean }>(`SELECT
    to_regclass($1) IS NOT NULL AS run,
    to_regclass($2) IS NOT NULL AS row,
    to_regclass($3) IS NOT NULL AS binding,
    to_regclass($4) IS NOT NULL AS backup,
    to_regclass($5) IS NOT NULL AS authority,
    to_regprocedure('public.app_reject_receptionist_destination_receipt_mutation()') IS NOT NULL AS fn,
    to_regprocedure('public.app_guard_receptionist_destination_recovery_epoch()') IS NOT NULL AS "guardFn",
    EXISTS (SELECT 1 FROM pg_trigger WHERE tgname='trg_receptionist_destination_recovery_epoch'
      AND tgrelid=to_regclass('public."ReceptionistClinic"')) AS "epochTrigger"
  `, RECEIPT_REGCLASSES);
  const flags = presence.rows[0];
  invariant(flags, 'Could not inspect destination recovery receipt objects');
  if (!flags.run && !flags.row && !flags.binding && !flags.backup && !flags.authority && !flags.fn
      && !flags.guardFn && !flags.epochTrigger) {
    invariant(allowAbsent, 'Destination recovery receipt objects are absent');
    return false;
  }
  invariant(flags.run && flags.row && flags.binding && flags.backup && flags.authority && flags.fn
    && flags.guardFn && flags.epochTrigger, 'Destination recovery receipt objects are partial or malformed');

  const relations = await client.query<{ name: string; kind: string; authorized: boolean }>(`
    SELECT c.relname AS name,c.relkind AS kind,c.relowner=current_user::regrole AS authorized
    FROM pg_class c WHERE c.oid=ANY($1::regclass[]) ORDER BY c.relname
  `, [RECEIPT_REGCLASSES]);
  invariant(relations.rowCount === 5 && relations.rows.every(row => row.kind === 'r' && row.authorized),
    'Destination recovery receipt tables are not exact migration-owner-owned base tables');

  const columns = await client.query<{ tableName: string; name: string; type: string; notNull: boolean; defaultValue: string }>(`
    SELECT c.relname AS "tableName",a.attname AS name,format_type(a.atttypid,a.atttypmod) AS type,
      a.attnotnull AS "notNull",coalesce(pg_get_expr(d.adbin,d.adrelid),'') AS "defaultValue"
    FROM pg_class c JOIN pg_attribute a ON a.attrelid=c.oid AND a.attnum>0 AND NOT a.attisdropped
    LEFT JOIN pg_attrdef d ON d.adrelid=a.attrelid AND d.adnum=a.attnum
    WHERE c.oid=ANY($1::regclass[]) ORDER BY c.relname,a.attnum
  `, [RECEIPT_REGCLASSES]);
  for (const [table, expected] of Object.entries(EXPECTED_RECEIPT_COLUMNS)) {
    const actual = columns.rows.filter(row => row.tableName === table)
      .map(row => [row.name, row.type, row.notNull, row.defaultValue]);
    invariant(canonicalJson(actual) === canonicalJson(expected),
      'Destination recovery receipt columns are malformed');
  }

  const constraints = await client.query<{ name: string; type: string; definition: string }>(`
    SELECT conname AS name,contype::text AS type,
      regexp_replace(pg_get_constraintdef(oid,true),'\\s+',' ','g') AS definition FROM pg_constraint
    WHERE contype <> 'n' AND conrelid=ANY($1::regclass[]) ORDER BY conname
  `, [RECEIPT_REGCLASSES]);
  const malformedConstraints = constraints.rows.filter(row => canonicalJson(EXPECTED_RECEIPT_CONSTRAINTS.get(row.name))
    !== canonicalJson([row.type, row.definition]));
  invariant(constraints.rowCount === EXPECTED_RECEIPT_CONSTRAINTS.size && malformedConstraints.length === 0,
    `Destination recovery receipt constraints are malformed (${constraints.rowCount}/${EXPECTED_RECEIPT_CONSTRAINTS.size}; ${malformedConstraints.map(row => `${row.name}:${row.definition}`).join(',')})`);

  const triggers = await client.query<{ tableName: string; triggerName: string; enabled: string; functionName: string; definition: string }>(`
    SELECT c.relname AS "tableName",t.tgname AS "triggerName",t.tgenabled AS enabled,p.proname AS "functionName"
      ,regexp_replace(pg_get_triggerdef(t.oid,true),'\\s+',' ','g') AS definition
    FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid JOIN pg_proc p ON p.oid=t.tgfoid
    WHERE NOT t.tgisinternal AND c.oid=ANY($1::regclass[]) ORDER BY c.relname,t.tgname
  `, [RECEIPT_REGCLASSES]);
  const expectedTriggers = new Map<string, [string, string]>([
    [RUN_TABLE, ['trg_receptionist_destination_run_immutable',
      `CREATE TRIGGER trg_receptionist_destination_run_immutable BEFORE DELETE OR UPDATE ON ${RUN_TABLE} FOR EACH ROW EXECUTE FUNCTION app_reject_receptionist_destination_receipt_mutation()`]],
    [ROW_TABLE, ['trg_receptionist_destination_row_immutable',
      `CREATE TRIGGER trg_receptionist_destination_row_immutable BEFORE DELETE OR UPDATE ON ${ROW_TABLE} FOR EACH ROW EXECUTE FUNCTION app_reject_receptionist_destination_receipt_mutation()`]],
    [BINDING_TABLE, ['trg_receptionist_destination_binding_immutable',
      `CREATE TRIGGER trg_receptionist_destination_binding_immutable BEFORE DELETE OR UPDATE ON ${BINDING_TABLE} FOR EACH ROW EXECUTE FUNCTION app_reject_receptionist_destination_receipt_mutation()`]],
    [BACKUP_TABLE, ['trg_receptionist_destination_backup_immutable',
      `CREATE TRIGGER trg_receptionist_destination_backup_immutable BEFORE DELETE OR UPDATE ON ${BACKUP_TABLE} FOR EACH ROW EXECUTE FUNCTION app_reject_receptionist_destination_receipt_mutation()`]],
    [AUTHORITY_TABLE, ['trg_receptionist_destination_invalid_authority_immutable',
      `CREATE TRIGGER trg_receptionist_destination_invalid_authority_immutable BEFORE DELETE OR UPDATE ON ${AUTHORITY_TABLE} FOR EACH ROW EXECUTE FUNCTION app_reject_receptionist_destination_receipt_mutation()`]],
  ]);
  invariant(triggers.rowCount === 5 && triggers.rows.every(row => canonicalJson(expectedTriggers.get(row.tableName))
    === canonicalJson([row.triggerName, row.definition]) && row.enabled === 'O'
    && row.functionName === 'app_reject_receptionist_destination_receipt_mutation'),
  `Destination recovery receipt immutability triggers are malformed or disabled (${canonicalJson(triggers.rows)})`);

  const fn = await client.query<{ authorized: boolean; language: string; securityDefiner: boolean; source: string }>(`
    SELECT p.proowner=current_user::regrole AS authorized,l.lanname AS language,
      p.prosecdef AS "securityDefiner",regexp_replace(p.prosrc,'\\s+','','g') AS source
    FROM pg_proc p JOIN pg_language l ON l.oid=p.prolang
    WHERE p.oid='public.app_reject_receptionist_destination_receipt_mutation()'::regprocedure
  `);
  invariant(fn.rowCount === 1 && fn.rows[0]?.authorized && fn.rows[0]?.language === 'plpgsql'
    && !fn.rows[0]?.securityDefiner
    && fn.rows[0]?.source === "BEGINRAISEEXCEPTION'receptionist_destination_reconciliation_receipt_is_immutable'USINGERRCODE='55000';END",
  'Destination recovery receipt immutability function is malformed');

  const guard = await client.query<{ authorized: boolean; language: string; securityDefiner: boolean;
    source: string; config: string[] | null }>(`
    SELECT p.proowner=current_user::regrole AS authorized,l.lanname AS language,
      p.prosecdef AS "securityDefiner",regexp_replace(p.prosrc,'\\s+','','g') AS source,p.proconfig AS config
    FROM pg_proc p JOIN pg_language l ON l.oid=p.prolang
    WHERE p.oid='public.app_guard_receptionist_destination_recovery_epoch()'::regprocedure
  `);
  const expectedGuardSource = RECEIPT_SCHEMA_SQL.split('$guard$')[1]!.replace(/\s+/g,'');
  invariant(guard.rowCount === 1 && guard.rows[0]?.authorized && guard.rows[0]?.language === 'plpgsql'
    && !guard.rows[0]?.securityDefiner && guard.rows[0]?.source === expectedGuardSource
    && canonicalJson(guard.rows[0]?.config) === canonicalJson(['search_path=pg_catalog, public']),
  'Destination recovery epoch guard function is malformed');
  const epochTrigger = await client.query<{ enabled: string; functionName: string; definition: string }>(`
    SELECT t.tgenabled AS enabled,p.proname AS "functionName",
      regexp_replace(pg_get_triggerdef(t.oid,true),'\\s+',' ','g') AS definition
    FROM pg_trigger t JOIN pg_proc p ON p.oid=t.tgfoid
    WHERE NOT t.tgisinternal AND t.tgrelid='public."ReceptionistClinic"'::regclass
      AND t.tgname='trg_receptionist_destination_recovery_epoch'
  `);
  invariant(epochTrigger.rowCount === 1 && epochTrigger.rows[0]?.enabled === 'O'
    && epochTrigger.rows[0]?.functionName === 'app_guard_receptionist_destination_recovery_epoch'
    && epochTrigger.rows[0]?.definition === 'CREATE TRIGGER trg_receptionist_destination_recovery_epoch BEFORE INSERT OR DELETE OR UPDATE OF phone, active ON "ReceptionistClinic" FOR EACH ROW EXECUTE FUNCTION app_guard_receptionist_destination_recovery_epoch()',
  'Destination recovery epoch guard trigger is malformed or disabled');

  const publicAcl = await client.query<{ allowed: boolean }>(`
    SELECT EXISTS (
      SELECT 1 FROM pg_class c CROSS JOIN LATERAL aclexplode(coalesce(c.relacl,acldefault('r',c.relowner))) acl
      WHERE c.oid=ANY($1::regclass[]) AND acl.grantee=0
    ) OR EXISTS (
      SELECT 1 FROM pg_proc p CROSS JOIN LATERAL aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) acl
      WHERE p.oid IN ('public.app_reject_receptionist_destination_receipt_mutation()'::regprocedure,
        'public.app_guard_receptionist_destination_recovery_epoch()'::regprocedure) AND acl.grantee=0
    ) AS allowed
  `, [RECEIPT_REGCLASSES]);
  invariant(publicAcl.rows[0]?.allowed === false, 'PUBLIC can access destination recovery receipt objects');
  invariant(!(await roleHasAnyReceiptPrivilege(client, 'app_rls'))
    && !(await roleHasAnyReceiptPrivilege(client, 'app_platform')),
  'Runtime role can access destination recovery receipt tables');
  const arbitraryAcl = await client.query<{ allowed: boolean }>(`SELECT
    EXISTS (
      SELECT 1 FROM pg_class c CROSS JOIN LATERAL aclexplode(coalesce(c.relacl,acldefault('r',c.relowner))) a
      WHERE c.oid=ANY($1::regclass[]) AND a.grantee<>c.relowner
    ) OR EXISTS (
      SELECT 1 FROM pg_proc p CROSS JOIN LATERAL aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) a
      WHERE p.oid IN ('public.app_reject_receptionist_destination_receipt_mutation()'::regprocedure,
        'public.app_guard_receptionist_destination_recovery_epoch()'::regprocedure)
        AND a.grantee<>p.proowner
    ) OR EXISTS (
      SELECT 1 FROM pg_roles r
      WHERE r.oid<>current_user::regrole AND pg_has_role(r.oid,current_user::regrole,'USAGE')
    ) AS allowed
  `, [RECEIPT_REGCLASSES]);
  invariant(arbitraryAcl.rows[0]?.allowed === false,
    'Non-owner grantee or effective owner-role member can access destination recovery evidence');
  return true;
}

async function ensureReceiptSchema(client: PoolClient): Promise<void> {
  const present = await assertReceiptSchema(client, true);
  if (present) return;
  await client.query(RECEIPT_SCHEMA_SQL);
  await assertReceiptSchema(client, false);
}

async function fileSha256(path: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const digest = createHash('sha256');
    const stream = createReadStream(path);
    stream.on('data', chunk => digest.update(chunk));
    stream.once('error', reject);
    stream.once('end', () => resolve(digest.digest('hex')));
  });
}

async function assertCustomDumpReadable(path: string): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const child = spawn('pg_restore', ['--list', path], { stdio: 'ignore' });
    child.once('error', () => reject(new RecoveryControlError('Backup artifact validation tool is unavailable')));
    child.once('exit', code => code === 0 ? resolve() : reject(new RecoveryControlError('Backup artifact is not a readable custom-format dump')));
  });
}

async function runProcess(command: string, args: string[]): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const child = spawn(command, args, { stdio: ['ignore','ignore','pipe'] });
    child.stderr.resume();
    child.once('error', reject);
    child.once('exit', code => code === 0 ? resolve() : reject(new RecoveryControlError(`${command} failed`)));
  });
}

async function loadBinding(client: PoolClient, planSha256: string): Promise<BackupBinding | null> {
  if (!(await tableExists(client, BINDING_TABLE))) return null;
  const result = await client.query<BackupBinding>(`SELECT * FROM "${BINDING_TABLE}" WHERE "planSha256"=$1 ORDER BY "createdAt" DESC LIMIT 1`, [planSha256]);
  return result.rows[0] ?? null;
}

async function loadBindingById(client: PoolClient, bindingSha256: string): Promise<BackupBinding | null> {
  if (!(await tableExists(client, BINDING_TABLE))) return null;
  const result = await client.query<BackupBinding>(`SELECT * FROM "${BINDING_TABLE}" WHERE "bindingSha256"=$1`, [bindingSha256]);
  return result.rows[0] ?? null;
}

async function loadBackupEvidence(client: PoolClient, planSha256: string): Promise<BackupEvidence | null> {
  if (!(await tableExists(client, BACKUP_TABLE))) return null;
  const result = await client.query<BackupEvidence>(`SELECT * FROM "${BACKUP_TABLE}" WHERE "planSha256"=$1 ORDER BY "verifiedAt" DESC LIMIT 1`, [planSha256]);
  return result.rows[0] ?? null;
}

async function loadBackupEvidenceByReceipt(client: PoolClient, receiptSha256: string): Promise<BackupEvidence | null> {
  if (!(await tableExists(client, BACKUP_TABLE))) return null;
  const result = await client.query<BackupEvidence>(`SELECT * FROM "${BACKUP_TABLE}" WHERE "verificationReceiptSha256"=$1`, [receiptSha256]);
  return result.rows[0] ?? null;
}

async function loadInvalidAuthorities(client: PoolClient, bindingSha256: string): Promise<InvalidRepairAuthority[]> {
  if (!(await tableExists(client, AUTHORITY_TABLE))) return [];
  const result = await client.query<InvalidRepairAuthority>(`SELECT * FROM "${AUTHORITY_TABLE}"
    WHERE "bindingSha256"=$1 ORDER BY "clinicId"`, [bindingSha256]);
  return result.rows;
}

async function verifyBinding(client: PoolClient, binding: BackupBinding): Promise<void> {
  const history = await migrationHazardHistory(client);
  const expected = sha256(canonicalJson(backupBindingPayload({
    planSha256: binding.planSha256, nonceSha256: binding.nonceSha256,
    targetDatabaseSha256: binding.targetDatabaseSha256,
    migrationAttemptSetSha256: binding.migrationAttemptSetSha256,
    invalidFixesSha256: binding.invalidFixesSha256,
    hazardAttemptCount: binding.hazardAttemptCount, planRowCount: binding.planRowCount,
    createdAt: binding.createdAt, expiresAt: binding.expiresAt,
  })));
  invariant(expected === binding.bindingSha256
    && binding.targetDatabaseSha256 === await databaseIdentitySha256(client)
    && binding.migrationAttemptSetSha256 === history.migrationAttemptSetSha256
    && binding.hazardAttemptCount === history.hazardAttemptCount,
  'Destination backup binding is incoherent with the current target/history');
}

async function verifyBackupEvidence(client: PoolClient, evidence: BackupEvidence, artifactPath: string | null,
  requireFresh: boolean): Promise<void> {
  const binding = await loadBindingById(client, evidence.bindingSha256);
  invariant(binding, 'Source-bound destination backup binding is absent');
  await verifyBinding(client, binding);
  const expected = sha256(canonicalJson(backupEvidencePayload({
    planSha256: evidence.planSha256, bindingSha256: evidence.bindingSha256,
    artifactSha256: evidence.artifactSha256, targetDatabaseSha256: evidence.targetDatabaseSha256,
    restoreDatabaseSha256: evidence.restoreDatabaseSha256,
    migrationAttemptSetSha256: evidence.migrationAttemptSetSha256,
    invalidFixesSha256: evidence.invalidFixesSha256,
    hazardAttemptCount: evidence.hazardAttemptCount, planRowCount: evidence.planRowCount,
    verifiedAt: evidence.verifiedAt, expiresAt: evidence.expiresAt,
  })));
  invariant(expected === evidence.verificationReceiptSha256
    && evidence.bindingSha256 === binding.bindingSha256
    && evidence.targetDatabaseSha256 === binding.targetDatabaseSha256
    && evidence.migrationAttemptSetSha256 === binding.migrationAttemptSetSha256
    && evidence.invalidFixesSha256 === binding.invalidFixesSha256
    && evidence.hazardAttemptCount === binding.hazardAttemptCount
    && evidence.planRowCount === binding.planRowCount
    && evidence.expiresAt.getTime() === binding.expiresAt.getTime()
    && evidence.targetDatabaseSha256 !== evidence.restoreDatabaseSha256,
  'Source-bound destination backup verification evidence is incoherent');
  const authorities = await loadInvalidAuthorities(client, evidence.bindingSha256);
  invariant(authorities.every(authority => canonicalJson(authority) === canonicalJson(sealInvalidRepairAuthority({
    bindingSha256: authority.bindingSha256, clinicId: authority.clinicId, tenantId: authority.tenantId,
    sourcePhoneHmac: authority.sourcePhoneHmac, resultingPhoneHmac: authority.resultingPhoneHmac,
    priorActive: authority.priorActive, resultingActive: authority.resultingActive,
  }))) && sha256(canonicalJson(authorities.map(authority => ({ clinicId: authority.clinicId,
    resultingPhoneHmac: authority.resultingPhoneHmac })))) === evidence.invalidFixesSha256,
  'Source-bound invalid-E.164 authority evidence is incoherent');
  if (requireFresh) {
    const now = await client.query<{ now: Date }>('SELECT clock_timestamp() AS now');
    invariant(evidence.verifiedAt <= now.rows[0]!.now && now.rows[0]!.now <= evidence.expiresAt,
      'Source-bound destination backup verification is expired or future-dated');
  }
  if (artifactPath) {
    invariant(await fileSha256(artifactPath) === evidence.artifactSha256,
      'Destination backup artifact differs from the restored, verified source backup');
    await assertCustomDumpReadable(artifactPath);
  }
}

async function roleHasAnyReceiptPrivilege(client: PoolClient, role: string): Promise<boolean> {
  const exists = await client.query<{ exists: boolean }>('SELECT EXISTS (SELECT 1 FROM pg_roles WHERE rolname=$1) AS exists', [role]);
  if (!exists.rows[0]?.exists) return false;
  const result = await client.query<{ allowed: boolean }>(`
    SELECT has_table_privilege($1,$2,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
        OR has_table_privilege($1,$3,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
        OR has_table_privilege($1,$4,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
        OR has_table_privilege($1,$5,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
        OR has_table_privilege($1,$6,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
        OR has_function_privilege($1,'public.app_reject_receptionist_destination_receipt_mutation()','EXECUTE')
        OR has_function_privilege($1,'public.app_guard_receptionist_destination_recovery_epoch()','EXECUTE') AS allowed
  `, [role, ...RECEIPT_REGCLASSES]);
  return result.rows[0]?.allowed === true;
}

async function verifyRun(client: PoolClient, run: RunRow): Promise<void> {
  const receiptResult = await client.query<ReceiptRow>(`
    SELECT "runId","clinicId","tenantId","canonicalPhoneSha256","priorActive","resultingActive","rowReceiptSha256"
    FROM "${ROW_TABLE}" WHERE "runId"=$1 ORDER BY "clinicId"
  `, [run.id]);
  const receipts = receiptResult.rows;
  for (const receipt of receipts) {
    const expected = sha256(canonicalJson(rowReceiptPayload(run.id, {
      clinicId: receipt.clinicId,
      tenantId: receipt.tenantId,
      canonicalPhoneSha256: receipt.canonicalPhoneSha256,
    })));
    invariant(receipt.priorActive && !receipt.resultingActive && expected === receipt.rowReceiptSha256,
      'Completed reconciliation row receipt is incoherent');
  }
  const groups = new Map<string, PlanRow[]>();
  for (const receipt of receipts) {
    const rows = groups.get(receipt.canonicalPhoneSha256) ?? [];
    rows.push({ clinicId: receipt.clinicId, tenantId: receipt.tenantId, canonicalPhoneSha256: receipt.canonicalPhoneSha256 });
    groups.set(receipt.canonicalPhoneSha256, rows);
  }
  invariant(groups.size === run.collisionGroupCount && [...groups.values()].every(group => group.length > 1),
    'Completed reconciliation group receipt is incoherent');
  const backup = await loadBackupEvidenceByReceipt(client, run.backupMetadataSha256);
  invariant(backup && backup.planSha256 === run.planSha256
    && backup.artifactSha256 === run.backupArtifactSha256,
  'Completed reconciliation run is not relationally bound to restored backup evidence');
  await verifyBackupEvidence(client, backup, null, false);
  const authorities = await loadInvalidAuthorities(client, backup.bindingSha256);
  for (const authority of authorities) {
    const expected = sealInvalidRepairAuthority({ bindingSha256: authority.bindingSha256,
      clinicId: authority.clinicId, tenantId: authority.tenantId, sourcePhoneHmac: authority.sourcePhoneHmac,
      resultingPhoneHmac: authority.resultingPhoneHmac, priorActive: authority.priorActive,
      resultingActive: authority.resultingActive });
    invariant(!authority.resultingActive && canonicalJson(expected) === canonicalJson(authority),
      'Completed invalid-E.164 repair authority is incoherent');
  }
  invariant(receipts.length + authorities.length === run.ambiguousRowCount
    && backup.planRowCount === run.ambiguousRowCount,
  'Completed reconciliation receipt row count is incoherent');
  const invalidFixesSha256 = sha256(canonicalJson(authorities.map(authority => ({ clinicId: authority.clinicId,
    resultingPhoneHmac: authority.resultingPhoneHmac }))));
  invariant(invalidFixesSha256 === backup.invalidFixesSha256,
    'Completed invalid-E.164 fixes are not bound to backup evidence');
  const reconstructed: ReconciliationPlan = {
    version: PLAN_VERSION,
    invalidRows: authorities.map(authority => ({ clinicId: authority.clinicId, tenantId: authority.tenantId,
      sourcePhoneSha256: authority.sourcePhoneHmac })).sort((left,right) => left.clinicId.localeCompare(right.clinicId)),
    groups: [...groups.entries()].map(([canonicalPhoneSha256, rows]) => ({
      canonicalPhoneSha256,
      rows: rows.sort((left, right) => left.clinicId.localeCompare(right.clinicId)),
    })).sort((left, right) => left.canonicalPhoneSha256.localeCompare(right.canonicalPhoneSha256)),
  };
  invariant(sha256(canonicalJson(reconstructed)) === run.planSha256, 'Completed reconciliation plan receipt is incoherent');
  const rowReceiptSetSha256 = sha256(canonicalJson([
    ...receipts.map(row => row.rowReceiptSha256),...authorities.map(row => row.repairAuthorityHmac),
  ].sort()));
  invariant(rowReceiptSetSha256 === run.rowReceiptSetSha256, 'Completed reconciliation receipt set is incoherent');
  const expectedRunReceipt = sha256(canonicalJson(runReceiptPayload({
    runId: run.id,
    planSha256: run.planSha256,
    backupMetadataSha256: run.backupMetadataSha256,
    backupArtifactSha256: run.backupArtifactSha256,
    collisionGroupCount: run.collisionGroupCount,
    ambiguousRowCount: run.ambiguousRowCount,
    rowReceiptSetSha256,
  })));
  invariant(expectedRunReceipt === run.receiptSha256, 'Completed reconciliation run receipt is incoherent');
  const allIds = [...receipts.map(row => row.clinicId),...authorities.map(row => row.clinicId)];
  invariant(new Set(allIds).size === allIds.length, 'Completed reconciliation has overlapping row evidence');
  const clinics = await client.query<ClinicRow>(`
    SELECT id,"tenantId",phone,active FROM "ReceptionistClinic" WHERE id=ANY($1::uuid[]) ORDER BY id
  `, [allIds]);
  invariant(clinics.rowCount === allIds.length, 'Reconciled clinic resource is missing');
  const byId = new Map(receipts.map(row => [row.clinicId, row]));
  const authorityById = new Map(authorities.map(row => [row.clinicId,row]));
  for (const clinic of clinics.rows) {
    const receipt = byId.get(clinic.id);
    const authority = authorityById.get(clinic.id);
    const normalized = isCanonicalizableE164(clinic.phone);
    invariant(!clinic.active && normalized.valid && ((receipt && receipt.tenantId === clinic.tenantId
      && phoneEvidenceHmac(normalized.canonical) === receipt.canonicalPhoneSha256)
      || (authority && authority.tenantId === clinic.tenantId
        && phoneEvidenceHmac(clinic.phone) === authority.resultingPhoneHmac)),
    'Reconciled clinic postcondition does not match its immutable receipt');
  }
}

async function loadRunByPlan(client: PoolClient, planSha256: string): Promise<RunRow | null> {
  if (!(await tableExists(client, RUN_TABLE)) || !(await tableExists(client, ROW_TABLE))) return null;
  const result = await client.query<RunRow>(`
    SELECT id,"planSha256","backupMetadataSha256","backupArtifactSha256","collisionGroupCount",
      "ambiguousRowCount","rowReceiptSetSha256","receiptSha256","completedAt"
    FROM "${RUN_TABLE}" WHERE "planSha256"=$1
  `, [planSha256]);
  return result.rows[0] ?? null;
}

async function analyze(client: PoolClient) {
  const plan = buildPlan(await loadClinicRows(client));
  return { plan, summary: summarizePlan(plan), failedMigrationRows: await unresolvedFailedMigrationCount(client),
    ...(await migrationHazardHistory(client)) };
}

async function backupVerify(client: PoolClient, connectionString: string) {
  const artifactPath = process.env.RECEPTIONIST_RECONCILIATION_BACKUP_ARTIFACT_PATH;
  const restoreUrl = process.env.RECEPTIONIST_RECONCILIATION_RESTORE_DATABASE_URL;
  invariant(artifactPath, 'A restricted destination backup artifact path is required');
  invariant(restoreUrl, 'A distinct empty restore database URL is required');
  invariant(process.env.RECEPTIONIST_RECONCILIATION_BACKUP_VERIFY_ACK === BACKUP_VERIFY_ACK,
    `Set RECEPTIONIST_RECONCILIATION_BACKUP_VERIFY_ACK=${BACKUP_VERIFY_ACK}`);
  try { await access(artifactPath); throw new RecoveryControlError('Destination backup artifact path already exists'); } catch (error) {
    if (error instanceof RecoveryControlError) throw error;
  }
  await client.query(`SELECT pg_advisory_lock(hashtextextended('receptionist-destination-reconciliation-v1',0))`);
  let binding: BackupBinding;
  try {
    await client.query('BEGIN ISOLATION LEVEL SERIALIZABLE');
    await client.query(`LOCK TABLE "ReceptionistClinic" IN SHARE ROW EXCLUSIVE MODE`);
    await ensureReceiptSchema(client);
    const state = await analyze(client);
    invariant(state.hazardAttemptCount > 0, 'Backup verification requires historical protected-migration hazard evidence');
    invariant(state.summary.invalidPhoneRows > 0 || state.summary.collisionGroups > 0,
      'Backup verification requires a destination recovery plan');
    const invalidFixes = await readInvalidFixes(state.plan);
    const planRowCount = state.summary.ambiguousActiveRows + state.summary.invalidPhoneRows;
    const existingBinding = await loadBinding(client, state.summary.planSha256);
    let reuseBinding = false;
    if (existingBinding) {
      await verifyBinding(client, existingBinding);
      const now = (await client.query<{ now: Date }>('SELECT clock_timestamp() AS now')).rows[0]!.now;
      reuseBinding = now <= existingBinding.expiresAt && !(await loadBackupEvidence(client, state.summary.planSha256));
    }
    if (existingBinding && reuseBinding) {
      invariant(existingBinding.invalidFixesSha256 === invalidFixes.invalidFixesSha256,
        'Invalid-E.164 fixes do not match the reusable source-bound binding');
      binding = existingBinding;
    } else {
      const createdAt = (await client.query<{ now: Date }>('SELECT clock_timestamp() AS now')).rows[0]!.now;
      const testTtl = process.env.NODE_ENV === 'test'
        ? Number(process.env.RECEPTIONIST_RECONCILIATION_TEST_BINDING_TTL_MS ?? 7_200_000) : 7_200_000;
      invariant(Number.isInteger(testTtl) && testTtl > 0 && testTtl <= 7_200_000, 'Backup binding TTL is invalid');
      const partial = {
        planSha256: state.summary.planSha256, nonceSha256: sha256(randomBytes(32).toString('hex')),
        targetDatabaseSha256: await databaseIdentitySha256(client),
        migrationAttemptSetSha256: state.migrationAttemptSetSha256,
        invalidFixesSha256: invalidFixes.invalidFixesSha256,
        hazardAttemptCount: state.hazardAttemptCount, planRowCount,
        createdAt, expiresAt: new Date(createdAt.getTime() + testTtl),
      };
      binding = { ...partial, bindingSha256: sha256(canonicalJson(backupBindingPayload(partial))) };
      await client.query(`INSERT INTO "${BINDING_TABLE}" VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`, [
        binding.planSha256,binding.bindingSha256,binding.nonceSha256,binding.targetDatabaseSha256,
        binding.migrationAttemptSetSha256,binding.invalidFixesSha256,binding.hazardAttemptCount,binding.planRowCount,
        binding.createdAt,binding.expiresAt,
      ]);
    }
    const clinics = new Map((await loadClinicRows(client)).map(row => [row.id,row]));
    const authorities = state.plan.invalidRows.map(planRow => {
      const clinic = clinics.get(planRow.clinicId);
      const replacement = invalidFixes.byId.get(planRow.clinicId);
      invariant(clinic && replacement && clinic.tenantId === planRow.tenantId
        && phoneEvidenceHmac(clinic.phone) === planRow.sourcePhoneSha256,
      'Invalid-E.164 repair authority source row drifted');
      return sealInvalidRepairAuthority({ bindingSha256: binding.bindingSha256, clinicId: clinic.id,
        tenantId: clinic.tenantId, sourcePhoneHmac: planRow.sourcePhoneSha256,
        resultingPhoneHmac: phoneEvidenceHmac(replacement), priorActive: clinic.active, resultingActive: false });
    });
    const persistedAuthorities = await loadInvalidAuthorities(client, binding.bindingSha256);
    if (persistedAuthorities.length === 0) {
      for (const authority of authorities) {
        await client.query(`INSERT INTO "${AUTHORITY_TABLE}" VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`, [
          authority.bindingSha256,authority.clinicId,authority.tenantId,authority.sourcePhoneHmac,
          authority.resultingPhoneHmac,authority.priorActive,authority.resultingActive,authority.repairAuthorityHmac,
        ]);
      }
    } else {
      invariant(canonicalJson(persistedAuthorities) === canonicalJson(authorities),
        'Reusable binding has incoherent invalid-E.164 repair authority');
    }
    await client.query('COMMIT');

    const dumpUrl = new URL(connectionString); dumpUrl.searchParams.delete('schema'); dumpUrl.searchParams.delete('options');
    await runProcess('pg_dump', ['--format=custom','--no-owner','--no-privileges','--file',artifactPath,dumpUrl.toString()]);
    const restorePool = new Pool({ connectionString: restoreUrl, max: 1 });
    try {
      const targetIdentity = await databaseIdentitySha256(client);
      const restored = await restorePool.connect();
      let restoreIdentity: string;
      try {
        restoreIdentity = await databaseIdentitySha256(restored);
        invariant(targetIdentity !== restoreIdentity, 'Backup restore database must be distinct from the target database');
        const versions = await Promise.all([
          client.query<{ version: number }>('SELECT current_setting(\'server_version_num\')::int version'),
          restored.query<{ version: number }>('SELECT current_setting(\'server_version_num\')::int version'),
        ]);
        invariant(versions[0].rows[0]?.version === versions[1].rows[0]?.version,
          'Backup restore database must use the exact target PostgreSQL version');
        const empty = await restored.query<{ objectCount: number; schemaCount: number; extensionCount: number }>(`
          SELECT
            ((SELECT count(*)::int FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
              WHERE n.nspname NOT LIKE 'pg_%' AND n.nspname<>'information_schema')
             +(SELECT count(*)::int FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
              WHERE n.nspname NOT LIKE 'pg_%' AND n.nspname<>'information_schema')
             +(SELECT count(*)::int FROM pg_type t JOIN pg_namespace n ON n.oid=t.typnamespace
              WHERE n.nspname NOT LIKE 'pg_%' AND n.nspname<>'information_schema'
                AND t.typtype IN ('b','c','d','e','m','r'))) AS "objectCount",
            (SELECT count(*)::int FROM pg_namespace WHERE nspname NOT LIKE 'pg_%'
              AND nspname NOT IN ('information_schema','public')) AS "schemaCount",
            (SELECT count(*)::int FROM pg_extension WHERE extname<>'plpgsql') AS "extensionCount"`);
        invariant(empty.rows[0]?.objectCount === 0 && empty.rows[0]?.schemaCount === 0
          && empty.rows[0]?.extensionCount === 0,
        'Backup restore database must contain no user objects, schemas, or extensions');
      } finally { restored.release(); }
      const restoreCliUrl = new URL(restoreUrl); restoreCliUrl.searchParams.delete('schema'); restoreCliUrl.searchParams.delete('options');
      await runProcess('pg_restore', ['--exit-on-error','--no-owner','--no-privileges','--dbname',restoreCliUrl.toString(),artifactPath]);
      const verifyClient = await restorePool.connect();
      try {
        const restoredBinding = await loadBindingById(verifyClient, binding.bindingSha256);
        const restoredAuthorities = await loadInvalidAuthorities(verifyClient, binding.bindingSha256);
        const restoredState = await analyze(verifyClient);
        invariant(restoredBinding && canonicalJson(restoredBinding) === canonicalJson(binding)
          && canonicalJson(restoredAuthorities) === canonicalJson(authorities)
          && restoredState.summary.planSha256 === binding.planSha256
          && restoredState.migrationAttemptSetSha256 === binding.migrationAttemptSetSha256
          && restoredState.hazardAttemptCount === binding.hazardAttemptCount,
        'Restored backup does not reproduce the exact target binding, plan, and hazard history');
        const artifactSha256 = await fileSha256(artifactPath);
        const verifiedAt = (await client.query<{ now: Date }>('SELECT clock_timestamp() AS now')).rows[0]!.now;
        invariant(verifiedAt <= binding.expiresAt, 'Destination backup verification binding expired during restore');
        const evidencePartial = {
          planSha256: binding.planSha256,bindingSha256: binding.bindingSha256,artifactSha256,
          targetDatabaseSha256: binding.targetDatabaseSha256,restoreDatabaseSha256: restoreIdentity,
          migrationAttemptSetSha256: binding.migrationAttemptSetSha256,
          invalidFixesSha256: binding.invalidFixesSha256,hazardAttemptCount: binding.hazardAttemptCount,
          planRowCount: binding.planRowCount,verifiedAt,expiresAt: binding.expiresAt,
        };
        const receipt = sha256(canonicalJson(backupEvidencePayload(evidencePartial)));
        await client.query(`INSERT INTO "${BACKUP_TABLE}" VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`, [
          evidencePartial.planSha256,evidencePartial.bindingSha256,evidencePartial.artifactSha256,
          evidencePartial.targetDatabaseSha256,evidencePartial.restoreDatabaseSha256,
          evidencePartial.migrationAttemptSetSha256,evidencePartial.invalidFixesSha256,
          evidencePartial.hazardAttemptCount,evidencePartial.planRowCount,
          evidencePartial.verifiedAt,evidencePartial.expiresAt,receipt,
        ]);
        return { planSha256: binding.planSha256, bindingSha256: binding.bindingSha256,
          artifactSha256, verificationReceiptSha256: receipt, hazardAttemptCount: binding.hazardAttemptCount };
      } finally { verifyClient.release(); }
    } finally { await restorePool.end(); }
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    await client.query(`SELECT pg_advisory_unlock(hashtextextended('receptionist-destination-reconciliation-v1',0))`).catch(() => undefined);
  }
}

async function apply(client: PoolClient, suppliedPlanSha256: string, artifactPath: string) {
  await client.query(`SELECT pg_advisory_lock(hashtextextended('receptionist-destination-reconciliation-v1',0))`);
  try {
    await client.query('BEGIN ISOLATION LEVEL SERIALIZABLE');
    try {
      invariant(await tableExists(client, 'ReceptionistClinic'), 'Receptionist destination table is absent');
      await client.query(`LOCK TABLE "ReceptionistClinic" IN SHARE ROW EXCLUSIVE MODE`);
      await assertReceiptSchema(client, true);
      const existing = await loadRunByPlan(client, suppliedPlanSha256);
      const backup = existing
        ? await loadBackupEvidenceByReceipt(client, existing.backupMetadataSha256)
        : await loadBackupEvidence(client, suppliedPlanSha256);
      invariant(backup, 'Source-bound restored backup verification is required for this plan');
      await verifyBackupEvidence(client, backup, artifactPath, !existing);
      if (existing) {
        invariant(existing.backupMetadataSha256 === backup.verificationReceiptSha256
          && existing.backupArtifactSha256 === backup.artifactSha256,
        'Completed reconciliation receipt is bound to different backup evidence');
        await verifyRun(client, existing);
        const replayState = await analyze(client);
        invariant(replayState.summary.invalidPhoneRows === 0 && replayState.summary.collisionGroups === 0,
          'Completed reconciliation replay postcondition failed');
        await client.query('COMMIT');
        return { replayed: true, receiptSha256: existing.receiptSha256 };
      }
      const current = await analyze(client);
      invariant(current.summary.planSha256 === suppliedPlanSha256, 'Destination recovery plan is stale or does not match');
      invariant(current.summary.collisionGroups > 0 || current.summary.invalidPhoneRows > 0,
        'Destination recovery found no recoverable destination hazards');
      const invalidFixes = await readInvalidFixes(current.plan);
      invariant(invalidFixes.invalidFixesSha256 === backup.invalidFixesSha256
        && backup.planRowCount === current.summary.ambiguousActiveRows + current.summary.invalidPhoneRows,
      'Destination recovery fixes or plan size differ from verified backup evidence');
      await assertReceiptSchema(client, false);

      const runId = randomUUID();
      const planRows = current.plan.groups.flatMap(group => group.rows).sort((left, right) => left.clinicId.localeCompare(right.clinicId));
      const receiptRows = planRows.map(row => ({
        ...row,
        rowReceiptSha256: sha256(canonicalJson(rowReceiptPayload(runId, row))),
      }));
      const authorities = await loadInvalidAuthorities(client, backup.bindingSha256);
      const clinicsById = new Map((await loadClinicRows(client)).map(row => [row.id,row]));
      invariant(authorities.length === current.plan.invalidRows.length, 'Invalid-E.164 repair authority set is incomplete');
      for (const authority of authorities) {
        const clinic = clinicsById.get(authority.clinicId);
        const replacement = invalidFixes.byId.get(authority.clinicId);
        const expected = clinic && replacement ? sealInvalidRepairAuthority({ bindingSha256: backup.bindingSha256,
          clinicId: clinic.id, tenantId: clinic.tenantId, sourcePhoneHmac: phoneEvidenceHmac(clinic.phone),
          resultingPhoneHmac: phoneEvidenceHmac(replacement), priorActive: clinic.active, resultingActive: false }) : null;
        invariant(expected && canonicalJson(expected) === canonicalJson(authority),
          'Invalid-E.164 repair authority does not match current source and owner-approved fix');
      }
      const rowReceiptSetSha256 = sha256(canonicalJson([
        ...receiptRows.map(row => row.rowReceiptSha256),...authorities.map(row => row.repairAuthorityHmac),
      ].sort()));
      const ambiguousRowCount = planRows.length + authorities.length;
      const receiptSha256 = sha256(canonicalJson(runReceiptPayload({
        runId,
        planSha256: suppliedPlanSha256,
        backupMetadataSha256: backup.verificationReceiptSha256,
        backupArtifactSha256: backup.artifactSha256,
        collisionGroupCount: current.summary.collisionGroups,
        ambiguousRowCount,
        rowReceiptSetSha256,
      })));
      await client.query(`SELECT set_config('app.receptionist_destination_recovery_binding',$1,true)`,
        [backup.bindingSha256]);
      await client.query(`SELECT set_config('app.receptionist_destination_recovery_evidence_key',$1,true)`,
        [process.env.RECEPTIONIST_RECONCILIATION_EVIDENCE_KEY]);
      const mutation = await client.query(`
        UPDATE "ReceptionistClinic" SET active=false,"updatedAt"=clock_timestamp()
        WHERE id=ANY($1::uuid[]) AND active
      `, [planRows.map(row => row.clinicId)]);
      invariant(mutation.rowCount === planRows.length, 'Destination recovery observed concurrent row drift');
      for (const authority of authorities) {
        const clinic = clinicsById.get(authority.clinicId)!;
        const replacement = invalidFixes.byId.get(authority.clinicId)!;
        const repaired = await client.query(`UPDATE "ReceptionistClinic"
          SET phone=$1,active=false,"updatedAt"=clock_timestamp()
          WHERE id=$2 AND "tenantId"=$3 AND phone=$4 AND active=$5`,
        [replacement,authority.clinicId,authority.tenantId,clinic.phone,authority.priorActive]);
        invariant(repaired.rowCount === 1, 'Invalid-E.164 destination repair observed concurrent row drift');
      }
      await client.query(`
        INSERT INTO "${RUN_TABLE}" (
          id,"planSha256","backupMetadataSha256","backupArtifactSha256","collisionGroupCount",
          "ambiguousRowCount","rowReceiptSetSha256","receiptSha256"
        ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
      `, [runId, suppliedPlanSha256, backup.verificationReceiptSha256, backup.artifactSha256,
        current.summary.collisionGroups, ambiguousRowCount, rowReceiptSetSha256, receiptSha256]);
      for (const row of receiptRows) {
        await client.query(`
          INSERT INTO "${ROW_TABLE}" (
            "runId","clinicId","tenantId","canonicalPhoneSha256","priorActive","resultingActive","rowReceiptSha256"
          ) VALUES ($1,$2,$3,$4,true,false,$5)
        `, [runId, row.clinicId, row.tenantId, row.canonicalPhoneSha256, row.rowReceiptSha256]);
      }
      const inserted = await loadRunByPlan(client, suppliedPlanSha256);
      invariant(inserted, 'Destination recovery receipt was not persisted');
      await verifyRun(client, inserted);
      const postcondition = await analyze(client);
      invariant(postcondition.summary.invalidPhoneRows === 0 && postcondition.summary.collisionGroups === 0,
        'Destination recovery postcondition failed');
      await client.query('COMMIT');
      return { replayed: false, receiptSha256 };
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    }
  } finally {
    await client.query(`SELECT pg_advisory_unlock(hashtextextended('receptionist-destination-reconciliation-v1',0))`)
      .catch(() => undefined);
  }
}

async function verifyPredeploy(client: PoolClient) {
  const state = await analyze(client);
  let receiptTablesPresent = await assertReceiptSchema(client, true);
  if (!receiptTablesPresent && await tableExists(client, 'ReceptionistClinic')
      && (state.hazardAttemptCount > 0 || state.summary.invalidPhoneRows > 0 || state.summary.collisionGroups > 0)) {
    await ensureReceiptSchema(client);
    receiptTablesPresent = true;
  }
  if (!receiptTablesPresent && await tableExists(client, '_prisma_migrations')) {
    const bootstrapAdvanced = await client.query<{ advanced: boolean }>(`SELECT EXISTS (
      SELECT 1 FROM "_prisma_migrations" WHERE migration_name IN ($1,$2)
    ) AS advanced`, [TARGET_MIGRATION,RECEIPT_STANDARDIZATION_MIGRATION]);
    invariant(!bootstrapAdvanced.rows[0]?.advanced,
      'Pre-deploy blocked: destination recovery controls are absent after migration bootstrap');
  }
  invariant(state.summary.invalidPhoneRows === 0, 'Pre-deploy blocked: invalid E.164 receptionist destinations remain');
  invariant(state.summary.collisionGroups === 0, 'Pre-deploy blocked: ambiguous active receptionist destinations remain');
  if (state.hazardAttemptCount > 0) {
    invariant(receiptTablesPresent, 'Pre-deploy blocked: failed destination migration lacks recovery receipts');
    const runs = await client.query<RunRow>(`
      SELECT id,"planSha256","backupMetadataSha256","backupArtifactSha256","collisionGroupCount",
        "ambiguousRowCount","rowReceiptSetSha256","receiptSha256","completedAt"
      FROM "${RUN_TABLE}" ORDER BY "completedAt" DESC
    `);
    invariant((runs.rowCount ?? 0) > 0, 'Pre-deploy blocked: failed destination migration lacks a completed recovery receipt');
    let coherent = false;
    for (const run of runs.rows) {
      try { await verifyRun(client, run); coherent = true; break; } catch { /* try an older immutable run */ }
    }
    invariant(coherent, 'Pre-deploy blocked: failed destination migration lacks a coherent completed recovery receipt');
  }
  return { failedMigrationRows: state.failedMigrationRows, hazardAttemptCount: state.hazardAttemptCount,
    migrationAttemptSetSha256: state.migrationAttemptSetSha256,
    receiptRequired: state.hazardAttemptCount > 0 };
}

export async function runReceptionistDestinationRecovery(
  mode: 'analyze' | 'backup-verify' | 'apply' | 'verify-predeploy',
): Promise<Record<string, unknown>> {
  const connectionString = process.env.DATABASE_MIGRATION_URL;
  invariant(connectionString, 'DATABASE_MIGRATION_URL is required');
  const parsed = new URL(connectionString);
  invariant(['postgres:', 'postgresql:'].includes(parsed.protocol), 'DATABASE_MIGRATION_URL must use PostgreSQL');
  invariant(decodeURIComponent(parsed.username) === process.env.DATABASE_MIGRATION_PRINCIPAL,
    'DATABASE_MIGRATION_URL principal does not match DATABASE_MIGRATION_PRINCIPAL');
  phoneEvidenceHmac('configuration-check');
  if (mode === 'apply') {
    invariant(process.env.RECEPTIONIST_RECONCILIATION_ACK === APPLY_ACK,
      `Set RECEPTIONIST_RECONCILIATION_ACK=${APPLY_ACK} after owner approval`);
    invariant(process.env.RECEPTIONIST_RECONCILIATION_PLAN_SHA256
      && SHA256.test(process.env.RECEPTIONIST_RECONCILIATION_PLAN_SHA256), 'Explicit reconciliation plan SHA-256 is required');
  }
  const artifactPath = process.env.RECEPTIONIST_RECONCILIATION_BACKUP_ARTIFACT_PATH;
  if (mode === 'apply') invariant(artifactPath, 'Verified source-bound backup artifact path is required');
  const pool = new Pool({ connectionString, max: 1 });
  const client = await pool.connect();
  try {
    await assertMigrationPrincipal(client);
    await assertTargetMigrationIntegrity(client);
    if (mode === 'analyze') {
      await client.query('BEGIN READ ONLY');
      try {
        const state = await analyze(client);
        await client.query('COMMIT');
        return { command: 'reconcile:receptionist-destinations', mode, ...state.summary,
          failedMigrationRows: state.failedMigrationRows, hazardAttemptCount: state.hazardAttemptCount,
          migrationAttemptSetSha256: state.migrationAttemptSetSha256, mutationCount: 0 };
      } catch (error) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw error;
      }
    }
    if (mode === 'backup-verify') {
      const result = await backupVerify(client, connectionString);
      return { command: 'reconcile:receptionist-destinations', mode, status: 'verified', ...result };
    }
    if (mode === 'verify-predeploy') {
      const state = await verifyPredeploy(client);
      return { command: 'reconcile:receptionist-destinations', mode, status: 'passed', ...state };
    }
    const suppliedPlan = process.env.RECEPTIONIST_RECONCILIATION_PLAN_SHA256!;
    const result = await apply(client, suppliedPlan, artifactPath!);
    return { command: 'reconcile:receptionist-destinations', mode, status: 'completed', planSha256: suppliedPlan,
      mutationStrategy: 'deactivate_all_ambiguous_destinations', ...result };
  } finally {
    client.release();
    await pool.end();
  }
}

async function main() {
  const mode = process.argv[2];
  invariant(mode === 'analyze' || mode === 'backup-verify' || mode === 'apply' || mode === 'verify-predeploy',
    'Usage: tsx server/scripts/reconcileReceptionistDestinations.ts analyze|backup-verify|apply|verify-predeploy');
  const result = await runReceptionistDestinationRecovery(mode);
  process.stdout.write(`${JSON.stringify(result)}\n`);
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  main().catch(error => {
    process.stderr.write(`${error instanceof RecoveryControlError ? error.message : 'Destination recovery control failed'}\n`);
    process.exitCode = 1;
  });
}

export const RECEPTIONIST_DESTINATION_RECOVERY_CONTROL = Object.freeze({
  targetMigration: TARGET_MIGRATION,
  applyAcknowledgement: APPLY_ACK,
  runTable: RUN_TABLE,
  rowTable: ROW_TABLE,
  backupSchemaVersion: BACKUP_VERSION,
  backupVerifyAcknowledgement: BACKUP_VERIFY_ACK,
  bindingTable: BINDING_TABLE,
  backupVerificationTable: BACKUP_TABLE,
  invalidRepairAuthorityTable: AUTHORITY_TABLE,
  verificationReceiptSchemaSql: RECEIPT_SCHEMA_SQL,
});
