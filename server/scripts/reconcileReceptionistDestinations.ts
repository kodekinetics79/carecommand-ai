import 'dotenv/config';

import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Pool, type PoolClient } from 'pg';

const TARGET_MIGRATION = '20260730143000_receptionist_configuration_integrity';
const TARGET_MIGRATION_SHA256 = '37bb36418f1accb884ed70b22a0e86a35fd1a61867729167751ee1328e74fbe4';
const APPLY_ACK = 'DEACTIVATE_ALL_AMBIGUOUS_RECEPTIONIST_DESTINATIONS';
const PLAN_VERSION = 'receptionist-destination-reconciliation-plan-v1';
const RECEIPT_VERSION = 'receptionist-destination-reconciliation-receipt-v1';
const BACKUP_VERSION = 'carecommand-receptionist-reconciliation-backup-v1';
const RUN_TABLE = '_carecommand_receptionist_destination_reconciliation_run';
const ROW_TABLE = '_carecommand_receptionist_destination_reconciliation_row';
const SHA256 = /^[0-9a-f]{64}$/;

type ClinicRow = { id: string; tenantId: string; phone: string; active: boolean };
type PlanRow = { clinicId: string; tenantId: string; canonicalPhoneSha256: string };
type PlanGroup = { canonicalPhoneSha256: string; rows: PlanRow[] };
type ReconciliationPlan = {
  version: typeof PLAN_VERSION;
  invalidRows: Array<{ clinicId: string; tenantId: string; sourcePhoneSha256: string }>;
  groups: PlanGroup[];
};
type BackupMetadata = {
  schemaVersion: typeof BACKUP_VERSION;
  archiveFormat: 'postgresql-custom';
  backupIdSha256: string;
  artifactSha256: string;
  createdAt: string;
  operatorRestoreTestAttestedAt: string;
  operatorRestoreTestAttestationSha256: string;
};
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
      invalidRows.push({ clinicId: row.id, tenantId: row.tenantId, sourcePhoneSha256: sha256(row.phone) });
      continue;
    }
    if (!row.active) continue;
    const canonicalPhoneSha256 = sha256(normalized.canonical);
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
CREATE TABLE IF NOT EXISTS "${RUN_TABLE}" (
  id uuid CONSTRAINT cc_rec_destination_run_pkey PRIMARY KEY,
  "planSha256" text NOT NULL CONSTRAINT cc_rec_destination_run_plan_key UNIQUE
    CONSTRAINT cc_rec_destination_run_plan_sha_check CHECK ("planSha256" ~ '^[0-9a-f]{64}$'),
  "backupMetadataSha256" text NOT NULL CONSTRAINT cc_rec_destination_run_metadata_sha_check CHECK ("backupMetadataSha256" ~ '^[0-9a-f]{64}$'),
  "backupArtifactSha256" text NOT NULL CONSTRAINT cc_rec_destination_run_artifact_sha_check CHECK ("backupArtifactSha256" ~ '^[0-9a-f]{64}$'),
  "collisionGroupCount" integer NOT NULL CONSTRAINT cc_rec_destination_run_group_count_check CHECK ("collisionGroupCount" > 0),
  "ambiguousRowCount" integer NOT NULL CONSTRAINT cc_rec_destination_run_row_count_check CHECK ("ambiguousRowCount" > 1),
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
REVOKE ALL ON TABLE "${RUN_TABLE}" FROM PUBLIC;
REVOKE ALL ON TABLE "${ROW_TABLE}" FROM PUBLIC;
REVOKE ALL ON FUNCTION app_reject_receptionist_destination_receipt_mutation() FROM PUBLIC;
DO $roles$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='app_rls') THEN
    EXECUTE 'REVOKE ALL ON TABLE "${RUN_TABLE}" FROM app_rls';
    EXECUTE 'REVOKE ALL ON TABLE "${ROW_TABLE}" FROM app_rls';
    EXECUTE 'REVOKE ALL ON FUNCTION app_reject_receptionist_destination_receipt_mutation() FROM app_rls';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='app_platform') THEN
    EXECUTE 'REVOKE ALL ON TABLE "${RUN_TABLE}" FROM app_platform';
    EXECUTE 'REVOKE ALL ON TABLE "${ROW_TABLE}" FROM app_platform';
    EXECUTE 'REVOKE ALL ON FUNCTION app_reject_receptionist_destination_receipt_mutation() FROM app_platform';
  END IF;
END
$roles$;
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
} as const;

const EXPECTED_RECEIPT_CONSTRAINTS = new Map<string, [string, string]>([
  ['cc_rec_destination_run_pkey', ['p', 'PRIMARY KEY (id)']],
  ['cc_rec_destination_run_plan_key', ['u', 'UNIQUE ("planSha256")']],
  ['cc_rec_destination_run_plan_sha_check', ['c', 'CHECK ("planSha256" ~ \'^[0-9a-f]{64}$\'::text)']],
  ['cc_rec_destination_run_metadata_sha_check', ['c', 'CHECK ("backupMetadataSha256" ~ \'^[0-9a-f]{64}$\'::text)']],
  ['cc_rec_destination_run_artifact_sha_check', ['c', 'CHECK ("backupArtifactSha256" ~ \'^[0-9a-f]{64}$\'::text)']],
  ['cc_rec_destination_run_group_count_check', ['c', 'CHECK ("collisionGroupCount" > 0)']],
  ['cc_rec_destination_run_row_count_check', ['c', 'CHECK ("ambiguousRowCount" > 1)']],
  ['cc_rec_destination_run_set_sha_check', ['c', 'CHECK ("rowReceiptSetSha256" ~ \'^[0-9a-f]{64}$\'::text)']],
  ['cc_rec_destination_run_receipt_sha_check', ['c', 'CHECK ("receiptSha256" ~ \'^[0-9a-f]{64}$\'::text)']],
  ['cc_rec_destination_row_run_fkey', ['f', `FOREIGN KEY ("runId") REFERENCES ${RUN_TABLE}(id) ON DELETE RESTRICT`]],
  ['cc_rec_destination_row_phone_sha_check', ['c', 'CHECK ("canonicalPhoneSha256" ~ \'^[0-9a-f]{64}$\'::text)']],
  ['cc_rec_destination_row_prior_check', ['c', 'CHECK ("priorActive")']],
  ['cc_rec_destination_row_result_check', ['c', 'CHECK (NOT "resultingActive")']],
  ['cc_rec_destination_row_receipt_sha_check', ['c', 'CHECK ("rowReceiptSha256" ~ \'^[0-9a-f]{64}$\'::text)']],
  ['cc_rec_destination_row_pkey', ['p', 'PRIMARY KEY ("runId", "clinicId")']],
]);

async function assertReceiptSchema(client: PoolClient, allowAbsent: boolean): Promise<boolean> {
  const presence = await client.query<{ run: boolean; row: boolean; fn: boolean }>(`SELECT
    to_regclass($1) IS NOT NULL AS run,
    to_regclass($2) IS NOT NULL AS row,
    to_regprocedure('public.app_reject_receptionist_destination_receipt_mutation()') IS NOT NULL AS fn
  `, [`public."${RUN_TABLE}"`, `public."${ROW_TABLE}"`]);
  const flags = presence.rows[0];
  invariant(flags, 'Could not inspect destination recovery receipt objects');
  if (!flags.run && !flags.row && !flags.fn) {
    invariant(allowAbsent, 'Destination recovery receipt objects are absent');
    return false;
  }
  invariant(flags.run && flags.row && flags.fn, 'Destination recovery receipt objects are partial or malformed');

  const relations = await client.query<{ name: string; kind: string; authorized: boolean }>(`
    SELECT c.relname AS name,c.relkind AS kind,c.relowner=current_user::regrole AS authorized
    FROM pg_class c WHERE c.oid=ANY($1::regclass[]) ORDER BY c.relname
  `, [[`public."${RUN_TABLE}"`, `public."${ROW_TABLE}"`]]);
  invariant(relations.rowCount === 2 && relations.rows.every(row => row.kind === 'r' && row.authorized),
    'Destination recovery receipt tables are not exact migration-owner-owned base tables');

  const columns = await client.query<{ tableName: string; name: string; type: string; notNull: boolean; defaultValue: string }>(`
    SELECT c.relname AS "tableName",a.attname AS name,format_type(a.atttypid,a.atttypmod) AS type,
      a.attnotnull AS "notNull",coalesce(pg_get_expr(d.adbin,d.adrelid),'') AS "defaultValue"
    FROM pg_class c JOIN pg_attribute a ON a.attrelid=c.oid AND a.attnum>0 AND NOT a.attisdropped
    LEFT JOIN pg_attrdef d ON d.adrelid=a.attrelid AND d.adnum=a.attnum
    WHERE c.oid=ANY($1::regclass[]) ORDER BY c.relname,a.attnum
  `, [[`public."${RUN_TABLE}"`, `public."${ROW_TABLE}"`]]);
  for (const [table, expected] of Object.entries(EXPECTED_RECEIPT_COLUMNS)) {
    const actual = columns.rows.filter(row => row.tableName === table)
      .map(row => [row.name, row.type, row.notNull, row.defaultValue]);
    invariant(canonicalJson(actual) === canonicalJson(expected),
      'Destination recovery receipt columns are malformed');
  }

  const constraints = await client.query<{ name: string; type: string; definition: string }>(`
    SELECT conname AS name,contype::text AS type,
      regexp_replace(pg_get_constraintdef(oid,true),'\\s+',' ','g') AS definition FROM pg_constraint
    WHERE conrelid=ANY($1::regclass[]) ORDER BY conname
  `, [[`public."${RUN_TABLE}"`, `public."${ROW_TABLE}"`]]);
  invariant(constraints.rowCount === EXPECTED_RECEIPT_CONSTRAINTS.size
    && constraints.rows.every(row => canonicalJson(EXPECTED_RECEIPT_CONSTRAINTS.get(row.name))
      === canonicalJson([row.type, row.definition])),
  'Destination recovery receipt constraints are malformed');

  const triggers = await client.query<{ tableName: string; triggerName: string; enabled: string; functionName: string; definition: string }>(`
    SELECT c.relname AS "tableName",t.tgname AS "triggerName",t.tgenabled AS enabled,p.proname AS "functionName"
      ,regexp_replace(pg_get_triggerdef(t.oid,true),'\\s+',' ','g') AS definition
    FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid JOIN pg_proc p ON p.oid=t.tgfoid
    WHERE NOT t.tgisinternal AND c.oid=ANY($1::regclass[]) ORDER BY c.relname,t.tgname
  `, [[`public."${RUN_TABLE}"`, `public."${ROW_TABLE}"`]]);
  const expectedTriggers = new Map<string, [string, string]>([
    [RUN_TABLE, ['trg_receptionist_destination_run_immutable',
      `CREATE TRIGGER trg_receptionist_destination_run_immutable BEFORE DELETE OR UPDATE ON ${RUN_TABLE} FOR EACH ROW EXECUTE FUNCTION app_reject_receptionist_destination_receipt_mutation()`]],
    [ROW_TABLE, ['trg_receptionist_destination_row_immutable',
      `CREATE TRIGGER trg_receptionist_destination_row_immutable BEFORE DELETE OR UPDATE ON ${ROW_TABLE} FOR EACH ROW EXECUTE FUNCTION app_reject_receptionist_destination_receipt_mutation()`]],
  ]);
  invariant(triggers.rowCount === 2 && triggers.rows.every(row => canonicalJson(expectedTriggers.get(row.tableName))
    === canonicalJson([row.triggerName, row.definition]) && row.enabled === 'O'
    && row.functionName === 'app_reject_receptionist_destination_receipt_mutation'),
  'Destination recovery receipt immutability triggers are malformed or disabled');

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

  const publicAcl = await client.query<{ allowed: boolean }>(`
    SELECT EXISTS (
      SELECT 1 FROM pg_class c CROSS JOIN LATERAL aclexplode(coalesce(c.relacl,acldefault('r',c.relowner))) acl
      WHERE c.oid=ANY($1::regclass[]) AND acl.grantee=0
    ) OR EXISTS (
      SELECT 1 FROM pg_proc p CROSS JOIN LATERAL aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) acl
      WHERE p.oid='public.app_reject_receptionist_destination_receipt_mutation()'::regprocedure AND acl.grantee=0
    ) AS allowed
  `, [[`public."${RUN_TABLE}"`, `public."${ROW_TABLE}"`]]);
  invariant(publicAcl.rows[0]?.allowed === false, 'PUBLIC can access destination recovery receipt objects');
  invariant(!(await roleHasAnyReceiptPrivilege(client, 'app_rls'))
    && !(await roleHasAnyReceiptPrivilege(client, 'app_platform')),
  'Runtime role can access destination recovery receipt tables');
  return true;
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

async function readBackupMetadata(): Promise<{ metadata: BackupMetadata; metadataSha256: string }> {
  const path = process.env.RECEPTIONIST_RECONCILIATION_BACKUP_METADATA_PATH;
  const artifactPath = process.env.RECEPTIONIST_RECONCILIATION_BACKUP_ARTIFACT_PATH;
  const expectedHash = process.env.RECEPTIONIST_RECONCILIATION_BACKUP_METADATA_SHA256;
  invariant(path, 'Verified backup metadata path is required');
  invariant(artifactPath, 'Local custom-format backup artifact path is required');
  invariant(expectedHash && SHA256.test(expectedHash), 'Verified backup metadata SHA-256 is required');
  let parsed: unknown;
  try { parsed = JSON.parse(await readFile(path, 'utf8')); } catch { throw new RecoveryControlError('Verified backup metadata is unreadable'); }
  invariant(parsed && typeof parsed === 'object' && !Array.isArray(parsed), 'Verified backup metadata is invalid');
  const metadata = parsed as Record<string, unknown>;
  const exactKeys = ['archiveFormat', 'artifactSha256', 'backupIdSha256', 'createdAt',
    'operatorRestoreTestAttestationSha256', 'operatorRestoreTestAttestedAt', 'schemaVersion'];
  invariant(JSON.stringify(Object.keys(metadata).sort()) === JSON.stringify(exactKeys), 'Verified backup metadata has unexpected fields');
  invariant(metadata.schemaVersion === BACKUP_VERSION, 'Verified backup metadata schema is unsupported');
  invariant(metadata.archiveFormat === 'postgresql-custom', 'Backup artifact must be PostgreSQL custom format');
  for (const key of ['backupIdSha256', 'artifactSha256', 'operatorRestoreTestAttestationSha256']) {
    invariant(typeof metadata[key] === 'string' && SHA256.test(metadata[key]), 'Verified backup metadata contains an invalid SHA-256');
  }
  const createdAt = new Date(String(metadata.createdAt));
  const attestedAt = new Date(String(metadata.operatorRestoreTestAttestedAt));
  invariant(Number.isFinite(createdAt.getTime()) && Number.isFinite(attestedAt.getTime()) && attestedAt >= createdAt,
    'Verified backup metadata timestamps are invalid');
  const metadataSha256 = sha256(canonicalJson(metadata));
  invariant(metadataSha256 === expectedHash, 'Verified backup metadata hash does not match');
  invariant(await fileSha256(artifactPath) === metadata.artifactSha256, 'Backup artifact SHA-256 does not match metadata');
  await assertCustomDumpReadable(artifactPath);
  return { metadata: metadata as BackupMetadata, metadataSha256 };
}

async function roleHasAnyReceiptPrivilege(client: PoolClient, role: string): Promise<boolean> {
  const exists = await client.query<{ exists: boolean }>('SELECT EXISTS (SELECT 1 FROM pg_roles WHERE rolname=$1) AS exists', [role]);
  if (!exists.rows[0]?.exists) return false;
  const result = await client.query<{ allowed: boolean }>(`
    SELECT has_table_privilege($1,$2,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
        OR has_table_privilege($1,$3,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
        OR has_function_privilege($1,'public.app_reject_receptionist_destination_receipt_mutation()','EXECUTE') AS allowed
  `, [role, `public."${RUN_TABLE}"`, `public."${ROW_TABLE}"`]);
  return result.rows[0]?.allowed === true;
}

async function verifyRun(client: PoolClient, run: RunRow): Promise<void> {
  const receiptResult = await client.query<ReceiptRow>(`
    SELECT "runId","clinicId","tenantId","canonicalPhoneSha256","priorActive","resultingActive","rowReceiptSha256"
    FROM "${ROW_TABLE}" WHERE "runId"=$1 ORDER BY "clinicId"
  `, [run.id]);
  invariant(receiptResult.rowCount === run.ambiguousRowCount, 'Completed reconciliation receipt row count is incoherent');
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
  const reconstructed: ReconciliationPlan = {
    version: PLAN_VERSION,
    invalidRows: [],
    groups: [...groups.entries()].map(([canonicalPhoneSha256, rows]) => ({
      canonicalPhoneSha256,
      rows: rows.sort((left, right) => left.clinicId.localeCompare(right.clinicId)),
    })).sort((left, right) => left.canonicalPhoneSha256.localeCompare(right.canonicalPhoneSha256)),
  };
  invariant(sha256(canonicalJson(reconstructed)) === run.planSha256, 'Completed reconciliation plan receipt is incoherent');
  const rowReceiptSetSha256 = sha256(canonicalJson(receipts.map(row => row.rowReceiptSha256).sort()));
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
  const clinics = await client.query<ClinicRow>(`
    SELECT id,"tenantId",phone,active FROM "ReceptionistClinic" WHERE id=ANY($1::uuid[]) ORDER BY id
  `, [receipts.map(row => row.clinicId)]);
  invariant(clinics.rowCount === receipts.length, 'Reconciled clinic resource is missing');
  const byId = new Map(receipts.map(row => [row.clinicId, row]));
  for (const clinic of clinics.rows) {
    const receipt = byId.get(clinic.id);
    const normalized = isCanonicalizableE164(clinic.phone);
    invariant(receipt && !clinic.active && normalized.valid && receipt.tenantId === clinic.tenantId
      && sha256(normalized.canonical) === receipt.canonicalPhoneSha256,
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
  return { plan, summary: summarizePlan(plan), failedMigrationRows: await unresolvedFailedMigrationCount(client) };
}

async function apply(client: PoolClient, suppliedPlanSha256: string, backup: Awaited<ReturnType<typeof readBackupMetadata>>) {
  await client.query(`SELECT pg_advisory_lock(hashtextextended('receptionist-destination-reconciliation-v1',0))`);
  try {
    await client.query('BEGIN ISOLATION LEVEL SERIALIZABLE');
    try {
      invariant(await tableExists(client, 'ReceptionistClinic'), 'Receptionist destination table is absent');
      await client.query(`LOCK TABLE "ReceptionistClinic" IN SHARE ROW EXCLUSIVE MODE`);
      await assertReceiptSchema(client, true);
      const existing = await loadRunByPlan(client, suppliedPlanSha256);
      if (existing) {
        invariant(existing.backupMetadataSha256 === backup.metadataSha256
          && existing.backupArtifactSha256 === backup.metadata.artifactSha256,
        'Completed reconciliation receipt is bound to different backup evidence');
        await verifyRun(client, existing);
        const replayState = await analyze(client);
        invariant(replayState.summary.invalidPhoneRows === 0 && replayState.summary.collisionGroups === 0,
          'Completed reconciliation replay postcondition failed');
        await client.query('COMMIT');
        return { replayed: true, receiptSha256: existing.receiptSha256 };
      }
      const current = await analyze(client);
      invariant(current.summary.invalidPhoneRows === 0, 'Destination recovery refuses invalid E.164 source rows');
      invariant(current.summary.planSha256 === suppliedPlanSha256, 'Destination recovery plan is stale or does not match');
      invariant(current.summary.collisionGroups > 0 && current.summary.ambiguousActiveRows > 1,
        'Destination recovery found no ambiguous active groups');
      await client.query(RECEIPT_SCHEMA_SQL);
      await assertReceiptSchema(client, false);

      const runId = randomUUID();
      const planRows = current.plan.groups.flatMap(group => group.rows).sort((left, right) => left.clinicId.localeCompare(right.clinicId));
      const receiptRows = planRows.map(row => ({
        ...row,
        rowReceiptSha256: sha256(canonicalJson(rowReceiptPayload(runId, row))),
      }));
      const rowReceiptSetSha256 = sha256(canonicalJson(receiptRows.map(row => row.rowReceiptSha256).sort()));
      const receiptSha256 = sha256(canonicalJson(runReceiptPayload({
        runId,
        planSha256: suppliedPlanSha256,
        backupMetadataSha256: backup.metadataSha256,
        backupArtifactSha256: backup.metadata.artifactSha256,
        collisionGroupCount: current.summary.collisionGroups,
        ambiguousRowCount: current.summary.ambiguousActiveRows,
        rowReceiptSetSha256,
      })));
      const mutation = await client.query(`
        UPDATE "ReceptionistClinic" SET active=false,"updatedAt"=clock_timestamp()
        WHERE id=ANY($1::uuid[]) AND active
      `, [planRows.map(row => row.clinicId)]);
      invariant(mutation.rowCount === planRows.length, 'Destination recovery observed concurrent row drift');
      await client.query(`
        INSERT INTO "${RUN_TABLE}" (
          id,"planSha256","backupMetadataSha256","backupArtifactSha256","collisionGroupCount",
          "ambiguousRowCount","rowReceiptSetSha256","receiptSha256"
        ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
      `, [runId, suppliedPlanSha256, backup.metadataSha256, backup.metadata.artifactSha256,
        current.summary.collisionGroups, current.summary.ambiguousActiveRows, rowReceiptSetSha256, receiptSha256]);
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
  invariant(state.summary.invalidPhoneRows === 0, 'Pre-deploy blocked: invalid E.164 receptionist destinations remain');
  invariant(state.summary.collisionGroups === 0, 'Pre-deploy blocked: ambiguous active receptionist destinations remain');
  const receiptTablesPresent = await assertReceiptSchema(client, true);
  if (state.failedMigrationRows > 0) {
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
  return { failedMigrationRows: state.failedMigrationRows, receiptRequired: state.failedMigrationRows > 0 };
}

export async function runReceptionistDestinationRecovery(
  mode: 'analyze' | 'apply' | 'verify-predeploy',
): Promise<Record<string, unknown>> {
  const connectionString = process.env.DATABASE_MIGRATION_URL;
  invariant(connectionString, 'DATABASE_MIGRATION_URL is required');
  const parsed = new URL(connectionString);
  invariant(['postgres:', 'postgresql:'].includes(parsed.protocol), 'DATABASE_MIGRATION_URL must use PostgreSQL');
  invariant(decodeURIComponent(parsed.username) === process.env.DATABASE_MIGRATION_PRINCIPAL,
    'DATABASE_MIGRATION_URL principal does not match DATABASE_MIGRATION_PRINCIPAL');
  if (mode === 'apply') {
    invariant(process.env.RECEPTIONIST_RECONCILIATION_ACK === APPLY_ACK,
      `Set RECEPTIONIST_RECONCILIATION_ACK=${APPLY_ACK} after owner approval`);
    invariant(process.env.RECEPTIONIST_RECONCILIATION_PLAN_SHA256
      && SHA256.test(process.env.RECEPTIONIST_RECONCILIATION_PLAN_SHA256), 'Explicit reconciliation plan SHA-256 is required');
  }
  const backup = mode === 'apply' ? await readBackupMetadata() : null;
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
          failedMigrationRows: state.failedMigrationRows, mutationCount: 0 };
      } catch (error) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw error;
      }
    }
    if (mode === 'verify-predeploy') {
      const state = await verifyPredeploy(client);
      return { command: 'reconcile:receptionist-destinations', mode, status: 'passed', ...state };
    }
    const suppliedPlan = process.env.RECEPTIONIST_RECONCILIATION_PLAN_SHA256!;
    const result = await apply(client, suppliedPlan, backup!);
    return { command: 'reconcile:receptionist-destinations', mode, status: 'completed', planSha256: suppliedPlan,
      mutationStrategy: 'deactivate_all_ambiguous_destinations', ...result };
  } finally {
    client.release();
    await pool.end();
  }
}

async function main() {
  const mode = process.argv[2];
  invariant(mode === 'analyze' || mode === 'apply' || mode === 'verify-predeploy',
    'Usage: tsx server/scripts/reconcileReceptionistDestinations.ts analyze|apply|verify-predeploy');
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
  verificationReceiptSchemaSql: RECEIPT_SCHEMA_SQL,
});
