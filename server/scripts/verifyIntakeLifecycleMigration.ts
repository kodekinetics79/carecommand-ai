import 'dotenv/config';

import { randomBytes, randomUUID } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Pool } from 'pg';
import { assertGeneratedDisposableName, assertLocalServerAddress, buildDisposableDatabasePlan, DISPOSABLE_ACK } from './withDisposableRlsDatabase';

const BASE_TARGET = '20260731080000_intake_lifecycle_integrity';
const EVIDENCE_TARGET = '20260731081000_intake_evidence_and_review_integrity';
const PRIVACY_TARGET = '20260731082000_intake_privacy_consent_authority';
const TARGET = '20260731082100_intake_revision_history_repair';
const migrations = join(process.cwd(), 'prisma', 'migrations');
const invariant: (value: unknown, message: string) => asserts value = (value, message) => {
  if (!value) throw new Error(message);
};
if (process.env.RLS_DISPOSABLE_DB_ACK !== DISPOSABLE_ACK) throw new Error(`Set RLS_DISPOSABLE_DB_ACK=${DISPOSABLE_ACK}`);

const plan = buildDisposableDatabasePlan({
  migrationUrl: process.env.DATABASE_MIGRATION_URL, acknowledgement: process.env.RLS_DISPOSABLE_DB_ACK,
  nodeEnv: process.env.NODE_ENV, suffix: `intake_dirty_${Date.now()}_${randomBytes(3).toString('hex')}`,
});
assertGeneratedDisposableName(plan.databaseName);
const admin = new Pool({ connectionString: plan.adminUrl, max: 1 });
const address = await admin.query<{ server: string | null }>('SELECT inet_server_addr()::text AS server');
assertLocalServerAddress(address.rows[0]?.server ?? null);
await admin.query(`CREATE DATABASE "${plan.databaseName}"`);
const owner = new Pool({ connectionString: plan.ownerUrl, max: 1 });

try {
  await owner.query(`CREATE TABLE IF NOT EXISTS "_prisma_migrations" (
    id varchar(36) PRIMARY KEY, checksum varchar(64) NOT NULL,
    finished_at timestamptz, migration_name varchar(255) NOT NULL, logs text,
    rolled_back_at timestamptz, started_at timestamptz NOT NULL DEFAULT now(),
    applied_steps_count integer NOT NULL DEFAULT 0
  )`);
  for (const folder of (await readdir(migrations, { withFileTypes: true })).filter(entry => entry.isDirectory() && entry.name < BASE_TARGET).map(entry => entry.name).sort()) {
    await owner.query(await readFile(join(migrations, folder, 'migration.sql'), 'utf8'));
  }
  const tenantId = randomUUID(); const branchId = randomUUID(); const patientId = randomUUID(); const appointmentId = randomUUID(); const finalAppointmentId = randomUUID();
  const reopenedAppointmentId = randomUUID(); const terminalHistoryAppointmentId = randomUUID(); const submittedCorrectionAppointmentId = randomUUID();
  await owner.query(`INSERT INTO "Tenant" (id,name,slug,"updatedAt") VALUES ($1,'Intake upgrade',$2,now())`, [tenantId, `intake-${tenantId.slice(0, 8)}`]);
  await owner.query(`INSERT INTO "Branch" (id,"tenantId",name,location,"updatedAt") VALUES ($1,$2,'A','Synthetic',now())`, [branchId, tenantId]);
  await owner.query(`INSERT INTO "Patient" (id,"tenantId","branchId","firstName","lastName",tags,"updatedAt") VALUES ($1,$2,$3,'Synthetic','Patient',ARRAY[]::text[],now())`, [patientId, tenantId, branchId]);
  await owner.query(`INSERT INTO "Appointment" (id,"tenantId","branchId","patientId",service,"startsAt","endsAt",channel,"updatedAt") VALUES ($1,$2,$3,$4,'Visit',now()+interval '1 day',now()+interval '25 hours','EMAIL',now())`, [appointmentId, tenantId, branchId, patientId]);
  await owner.query(`INSERT INTO "Appointment" (id,"tenantId","branchId","patientId",service,"startsAt","endsAt",channel,"updatedAt") VALUES ($1,$2,$3,$4,'Final visit',now()+interval '2 days',now()+interval '49 hours','EMAIL',now())`, [finalAppointmentId, tenantId, branchId, patientId]);
  for (const [id, service, days] of [[reopenedAppointmentId, 'Reopened visit', 3], [terminalHistoryAppointmentId, 'Terminal history visit', 4], [submittedCorrectionAppointmentId, 'Submitted correction visit', 5]] as const) {
    await owner.query(`INSERT INTO "Appointment" (id,"tenantId","branchId","patientId",service,"startsAt","endsAt",channel,"updatedAt") VALUES ($1,$2,$3,$4,$5,now()+($6::text||' days')::interval,now()+($6::text||' days')::interval+interval '1 hour','EMAIL',now())`, [id, tenantId, branchId, patientId, service, days]);
  }
  const older = randomUUID(); const newer = randomUUID();
  await owner.query(`INSERT INTO "PatientIntakePacket" (id,"tenantId","patientId","appointmentId",status,source,"publicTokenHash","tokenExpiresAt","createdAt","updatedAt") VALUES
    ($1,$2,$3,$4,'submitted','staff','older-token',now()+interval '1 day',now()-interval '2 hours',now()-interval '2 hours'),
    ($5,$2,$3,$4,'draft','staff','newer-token',now()+interval '1 day',now()-interval '1 hour',now()-interval '1 hour')`, [older, tenantId, patientId, appointmentId, newer]);
  await owner.query(`UPDATE "PatientIntakePacket" SET "submittedAt"=now()-interval '2 hours' WHERE id=$1`, [older]);
  const finalDecision = randomUUID(); const retiredBesideFinal = randomUUID(); const newerBesideFinal = randomUUID();
  await owner.query(`INSERT INTO "PatientIntakePacket" (id,"tenantId","patientId","appointmentId",status,source,"publicTokenHash","tokenExpiresAt","submittedAt","reviewedAt","createdAt","updatedAt") VALUES
    ($1,$2,$3,$4,'approved','staff','terminal-token',now()+interval '1 day',now()-interval '4 hours',now()-interval '3 hours',now()-interval '3 hours',now()-interval '3 hours'),
    ($5,$2,$3,$4,'submitted','staff','retired-final-token',now()+interval '1 day',now()-interval '4 hours',NULL,now()-interval '2 hours',now()-interval '2 hours'),
    ($6,$2,$3,$4,'draft','staff','newer-final-token',now()+interval '1 day',NULL,NULL,now()-interval '1 hour',now()-interval '1 hour')`,
  [finalDecision, tenantId, patientId, finalAppointmentId, retiredBesideFinal, newerBesideFinal]);
  const legacyConsentId = randomUUID();
  await owner.query(`INSERT INTO "PatientConsentRecord" (
    id,"tenantId","packetId","patientId","consentType",status,version,"consentTextSnapshot",source,"acceptedAt","updatedAt"
  ) VALUES ($1,$2,$3,$4,'payment_policy','accepted','legacy',NULL,'intake',now()-interval '2 hours',now()-interval '2 hours')`,
  [legacyConsentId, tenantId, older, patientId]);
  const legacyCommunicationConsentId = randomUUID();
  await owner.query(`INSERT INTO "PatientConsentRecord" (
    id,"tenantId","packetId","patientId","consentType",status,version,"consentTextSnapshot",source,"acceptedAt","updatedAt"
  ) VALUES ($1,$2,$3,$4,'communication_sms','accepted','legacy',NULL,'intake',NULL,now()-interval '2 hours')`,
  [legacyCommunicationConsentId, tenantId, older, patientId]);

  await owner.query(await readFile(join(migrations, BASE_TARGET, 'migration.sql'), 'utf8'));
  const incorrectlyRanked = await owner.query<{ id: string; status: string }>(`SELECT id,status FROM "PatientIntakePacket" WHERE "appointmentId"=$1 ORDER BY "createdAt"`, [appointmentId]);
  invariant(incorrectlyRanked.rows[0]?.status === 'cancelled' && incorrectlyRanked.rows[1]?.status === 'draft', 'dirty fixture did not reproduce timestamp-only retirement');

  // Legitimate post-0800 revision histories. These model real governed reopen
  // operations that existed before the 0820 correction was deployed.
  const rejectedPrior = randomUUID(); const reopenedSent = randomUUID();
  const approvedHistory = randomUUID(); const rejectedHistory = randomUUID();
  const approvedPrior = randomUUID(); const submittedCorrection = randomUUID();
  await owner.query(`INSERT INTO "PatientIntakePacket" (id,"tenantId","patientId","appointmentId",status,source,revision,"reopenedFromPacketId","publicTokenHash","tokenExpiresAt","submittedAt","reviewedAt","createdAt","updatedAt") VALUES
    ($1,$2,$3,$4,'rejected','staff',1,NULL,'rejected-status-token',now()+interval '1 day',now()-interval '3 hours',now()-interval '2 hours',now()-interval '3 hours',now()-interval '2 hours'),
    ($5,$2,$3,$4,'sent','staff_reopen',2,$1,'reopened-raw-hash',now()+interval '1 day',NULL,NULL,now()-interval '1 hour',now()-interval '1 hour'),
    ($6,$2,$3,$7,'approved','staff',1,NULL,'approved-history-token',now()+interval '1 day',now()-interval '5 hours',now()-interval '4 hours',now()-interval '5 hours',now()-interval '4 hours'),
    ($8,$2,$3,$7,'rejected','staff',2,NULL,'rejected-history-token',now()+interval '1 day',now()-interval '3 hours',now()-interval '2 hours',now()-interval '3 hours',now()-interval '2 hours'),
    ($9,$2,$3,$10,'approved','staff',1,NULL,'approved-prior-token',now()+interval '1 day',now()-interval '4 hours',now()-interval '3 hours',now()-interval '4 hours',now()-interval '3 hours'),
    ($11,$2,$3,$10,'submitted','staff_reopen',2,$9,'submitted-correction-token',now()+interval '1 day',now()-interval '1 hour',NULL,now()-interval '1 hour',now()-interval '1 hour')`,
  [rejectedPrior, tenantId, patientId, reopenedAppointmentId, reopenedSent, approvedHistory, terminalHistoryAppointmentId, rejectedHistory, approvedPrior, submittedCorrectionAppointmentId, submittedCorrection]);
  for (const [packetId, priorPacketId, revision] of [[reopenedSent, rejectedPrior, 2], [submittedCorrection, approvedPrior, 2]] as const) {
    await owner.query(`INSERT INTO "AuditEvent" (id,"tenantId",action,resource,"resourceId","userAgent",metadata,"occurredAt") VALUES ($1,$2,'intake.packet.reopened','patientIntake',$3,'dirty-upgrade-fixture',jsonb_build_object('priorPacketId',$4::text,'revision',$5::int),now()-interval '30 minutes')`, [randomUUID(), tenantId, packetId, priorPacketId, revision]);
  }

  await owner.query(await readFile(join(migrations, EVIDENCE_TARGET, 'migration.sql'), 'utf8'));
  const incorrectlyResurrected = await owner.query<{ id: string; status: string }>(`SELECT id,status FROM "PatientIntakePacket" WHERE "appointmentId"=$1 ORDER BY "createdAt"`, [finalAppointmentId]);
  invariant(incorrectlyResurrected.rows.some(row => row.id === finalDecision && row.status === 'approved'), 'terminal adversary lost its final decision before the follow-up');
  invariant(incorrectlyResurrected.rows.some(row => row.id === retiredBesideFinal && row.status === 'submitted'), 'dirty fixture did not reproduce resurrection beside an approved packet');

  await owner.query(await readFile(join(migrations, PRIVACY_TARGET, 'migration.sql'), 'utf8'));
  const rows = await owner.query<{ id: string; status: string; token: string | null; revision: number }>(`SELECT id,status,"publicTokenHash" token,revision FROM "PatientIntakePacket" WHERE "appointmentId"=$1 ORDER BY "createdAt"`, [appointmentId]);
  invariant(rows.rows[0]?.id === older && rows.rows[0].status === 'submitted' && rows.rows[0].revision === 1, 'authoritative submitted packet was not restored');
  invariant(rows.rows[1]?.id === newer && rows.rows[1].status === 'cancelled' && rows.rows[1].token === null && rows.rows[1].revision === 2, 'newer draft was not safely retired with deterministic revision evidence');
  const migrationAudits = await owner.query<{ count: string }>(`SELECT count(*)::text count FROM "AuditEvent" WHERE "tenantId"=$1 AND action='intake.migration.lifecycle_authority_corrected' AND metadata->>'migration'=$2`, [tenantId, EVIDENCE_TARGET]);
  invariant(Number(migrationAudits.rows[0]?.count) >= 2, 'authority correction did not write durable PHI-free audit evidence');
  const finalAuthorityRows = await owner.query<{ id: string; status: string; token: string | null }>(`SELECT id,status,"publicTokenHash" token FROM "PatientIntakePacket" WHERE "appointmentId"=$1 ORDER BY "createdAt"`, [finalAppointmentId]);
  invariant(finalAuthorityRows.rows.some(row => row.id === finalDecision && row.status === 'approved' && row.token === 'terminal-token'), 'approved authority was not preserved exactly');
  invariant(finalAuthorityRows.rows.filter(row => row.id !== finalDecision).every(row => row.status === 'cancelled' && row.token === null), 'migration-retired duplicate was resurrected beside a final decision');
  const terminalAudits = await owner.query<{ count: string }>(`SELECT count(*)::text count FROM "AuditEvent" WHERE "tenantId"=$1 AND action='intake.migration.terminal_authority_corrected' AND metadata->>'migration'=$2`, [tenantId, PRIVACY_TARGET]);
  invariant(Number(terminalAudits.rows[0]?.count) >= 1, 'terminal authority correction did not write durable PHI-free audit evidence');

  const brokenReopen = await owner.query<{ status: string; token: string | null }>(`SELECT status,"publicTokenHash" token FROM "PatientIntakePacket" WHERE id=$1`, [reopenedSent]);
  invariant(brokenReopen.rows[0]?.status === 'cancelled' && brokenReopen.rows[0]?.token === null, 'fixture did not reproduce 0820 reopened-correction loss');
  const brokenTerminalHistory = await owner.query<{ status: string }>(`SELECT status FROM "PatientIntakePacket" WHERE id=$1`, [approvedHistory]);
  invariant(brokenTerminalHistory.rows[0]?.status === 'cancelled', 'fixture did not reproduce 0820 terminal-history loss');

  const repairSql = await readFile(join(migrations, TARGET, 'migration.sql'), 'utf8');
  await owner.query(repairSql);
  const repairedReopen = await owner.query<{ status: string; token: string | null; metadata: Record<string, unknown> }>(`SELECT status,"publicTokenHash" token,metadata FROM "PatientIntakePacket" WHERE id=$1`, [reopenedSent]);
  invariant(repairedReopen.rows[0]?.status === 'draft' && repairedReopen.rows[0]?.token === null && repairedReopen.rows[0]?.metadata.secureLinkReissueRequired === true, 'reopened sent revision was not restored fail-safe for governed token reissue');
  const repairedSubmitted = await owner.query<{ status: string; token: string | null; metadata: Record<string, unknown> }>(`SELECT status,"publicTokenHash" token,metadata FROM "PatientIntakePacket" WHERE id=$1`, [submittedCorrection]);
  invariant(repairedSubmitted.rows[0]?.status === 'submitted' && repairedSubmitted.rows[0]?.token === null && repairedSubmitted.rows[0]?.metadata.publicStatusLinkLost === true, 'submitted correction history was not restored with lost-link evidence');
  const repairedTerminals = await owner.query<{ id: string; status: string }>(`SELECT id,status FROM "PatientIntakePacket" WHERE "appointmentId"=$1`, [terminalHistoryAppointmentId]);
  invariant(repairedTerminals.rows.some(row => row.id === approvedHistory && row.status === 'approved') && repairedTerminals.rows.some(row => row.id === rejectedHistory && row.status === 'rejected'), 'multiple terminal history was not restored exactly');
  const finalAuthorityAfterRepair = await owner.query<{ id: string; status: string }>(`SELECT id,status FROM "PatientIntakePacket" WHERE "appointmentId"=$1`, [finalAppointmentId]);
  invariant(finalAuthorityAfterRepair.rows.some(row => row.id === finalDecision && row.status === 'approved') && finalAuthorityAfterRepair.rows.filter(row => row.id !== finalDecision).every(row => row.status === 'cancelled'), 'repair resurrected an unproven migration-retired duplicate');
  const repairAuditBeforeRepeat = await owner.query<{ count: string }>(`SELECT count(*)::text count FROM "AuditEvent" WHERE "tenantId"=$1 AND action='intake.migration.revision_history_repaired' AND metadata->>'migration'=$2`, [tenantId, TARGET]);
  invariant(Number(repairAuditBeforeRepeat.rows[0]?.count) === 3, 'revision history repair audit cardinality is not exact');
  await owner.query(repairSql);
  const repairAuditAfterRepeat = await owner.query<{ count: string }>(`SELECT count(*)::text count FROM "AuditEvent" WHERE "tenantId"=$1 AND action='intake.migration.revision_history_repaired' AND metadata->>'migration'=$2`, [tenantId, TARGET]);
  invariant(repairAuditAfterRepeat.rows[0]?.count === repairAuditBeforeRepeat.rows[0]?.count, 'revision history repair was not repeat-idempotent');
  const consentEvidence = await owner.query<{ templateId: string | null; version: string; snapshot: string | null; hash: string | null }>(`
    SELECT "templateId",version,"consentTextSnapshot" snapshot,"contentHash" hash
    FROM "PatientConsentRecord" WHERE id=$1`, [legacyConsentId]);
  invariant(
    consentEvidence.rows[0]?.templateId === 'payment_policy:v1'
      && consentEvidence.rows[0]?.version === 'v1'
      && consentEvidence.rows[0]?.snapshot === 'I have reviewed and accept the clinic payment and deposit policy presented for this intake.'
      && consentEvidence.rows[0]?.hash === '610b6ecc6d043faeeb04c25c332c4eebf8fd6dc30d1bb389985cb84714609504',
    'legacy consent did not receive canonical durable template evidence',
  );
  const communicationEvidence = await owner.query<{ status: string; templateId: string | null; version: string; snapshot: string | null; hash: string | null; purpose: string | null; jurisdiction: string | null; acceptedAt: Date | null; revokedAt: Date | null }>(`
    SELECT status,"templateId",version,"consentTextSnapshot" snapshot,"contentHash" hash,purpose,jurisdiction,"acceptedAt","revokedAt"
    FROM "PatientConsentRecord" WHERE id=$1`, [legacyCommunicationConsentId]);
  invariant(
    communicationEvidence.rows[0]?.status === 'legacy_unverified'
      && communicationEvidence.rows[0]?.templateId === null
      && communicationEvidence.rows[0]?.hash === null
      && communicationEvidence.rows[0]?.purpose === null
      && communicationEvidence.rows[0]?.jurisdiction === null,
    'legacy communication opt-in was falsely promoted instead of quarantined',
  );
  const quarantineAudits = await owner.query<{ count: string }>(`SELECT count(*)::text count FROM "AuditEvent" WHERE "tenantId"=$1 AND action='intake.migration.communication_consent_quarantined' AND "resourceId"=$2`, [tenantId, legacyCommunicationConsentId]);
  invariant(Number(quarantineAudits.rows[0]?.count) === 1, 'legacy communication opt-in quarantine was not audited');
  let unboundConsentRejected = false;
  try {
    await owner.query(`INSERT INTO "PatientConsentRecord" (id,"tenantId","packetId","patientId","consentType",status,version,source,"acceptedAt","updatedAt") VALUES ($1,$2,$3,$4,'communication_sms','accepted','v1','intake',now(),now())`, [randomUUID(), tenantId, older, patientId]);
  } catch { unboundConsentRejected = true; }
  invariant(unboundConsentRejected, 'database accepted a new communication opt-in without governed evidence');
  let duplicateRejected = false;
  try { await owner.query(`INSERT INTO "PatientIntakePacket" ("tenantId","patientId","appointmentId",status,source,"updatedAt") VALUES ($1,$2,$3,'draft','staff',now())`, [tenantId, patientId, appointmentId]); } catch { duplicateRejected = true; }
  invariant(duplicateRejected, 'active appointment uniqueness did not reject a duplicate');
  let revisionRejected = false;
  try { await owner.query(`INSERT INTO "PatientIntakePacket" ("tenantId","patientId","appointmentId",status,source,revision,"updatedAt") VALUES ($1,$2,$3,'rejected','staff',2,now())`, [tenantId, patientId, appointmentId]); } catch { revisionRejected = true; }
  invariant(revisionRejected, 'appointment revision uniqueness did not reject duplicate evidence');
  let reverseTransitionRejected = false;
  try { await owner.query(`UPDATE "PatientIntakePacket" SET status='in_progress' WHERE id=$1`, [older]); } catch { reverseTransitionRejected = true; }
  invariant(reverseTransitionRejected, 'reverse lifecycle transition was accepted');
  let finalChildInsertRejected = false;
  try { await owner.query(`INSERT INTO "PatientIntakeSection" ("tenantId","packetId","sectionType","updatedAt") VALUES ($1,$2,'demographics',now())`, [tenantId, older]); } catch { finalChildInsertRejected = true; }
  invariant(finalChildInsertRejected, 'final packet accepted inserted section evidence');
} finally {
  await owner.end();
  assertGeneratedDisposableName(plan.databaseName);
  await admin.query(`DROP DATABASE "${plan.databaseName}" WITH (FORCE)`);
  await admin.end();
}

console.log('Intake lifecycle dirty-upgrade verification passed');
