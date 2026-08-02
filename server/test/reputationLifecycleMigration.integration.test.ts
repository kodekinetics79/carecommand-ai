import 'dotenv/config';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { Pool, type PoolClient } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const ownerUrl = process.env.SYNTHETIC_DATABASE_URL;
const destructiveUpgradeEnabled = process.env.REPUTATION_DIRTY_UPGRADE_TEST === '1';
const migrationSql = readFileSync(new URL('../../prisma/migrations/20260802024000_reputation_lifecycle_integrity/migration.sql', import.meta.url), 'utf8');
const pool = ownerUrl && destructiveUpgradeEnabled ? new Pool({ connectionString: ownerUrl, max: 4 }) : null;

const ids = {
  tenant: randomUUID(), branchA: randomUUID(), branchB: randomUUID(), patient: randomUUID(),
  dirtyReview: randomUUID(), dirtyCase: randomUUID(), normalizedCase: randomUUID(), dirtyRequest: randomUUID(),
  defaultAdmin: randomUUID(), billing: randomUUID(), overrideBilling: randomUUID(),
  revokedAdmin: randomUUID(), malformedManager: randomUUID(), crossBranchAdmin: randomUUID(),
};
const phiNeedle = 'patient-secret-needle-7492';

async function runtime<T>(actorId: string, role: string, operation: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool!.connect();
  try {
    await client.query('BEGIN');
    await client.query('SET LOCAL ROLE app_rls');
    await client.query(`SELECT set_config('app.current_tenant_id',$1,true),
      set_config('app.current_actor_id',$2,true),set_config('app.current_actor_role',$3,true),
      set_config('app.current_context_source','request',true)`, [ids.tenant, actorId, role]);
    const result = await operation(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

async function createOwnerReview(platform = 'internal', branchId = ids.branchA) {
  const id = randomUUID();
  const row = await pool!.query<{ updatedAt: Date }>(`INSERT INTO "Review"
    (id,"tenantId","branchId",rating,text,platform,sentiment,responded,"responseStatus","updatedAt")
    VALUES ($1,$2,$3,3,'Synthetic review',$4,'neutral',false,'unresponded',clock_timestamp())
    RETURNING "updatedAt"`, [id, ids.tenant, branchId, platform]);
  return { id, updatedAt: row.rows[0]!.updatedAt };
}

async function callResponse(
  actorId: string,
  role: string,
  review: { id: string; updatedAt: Date },
  action: 'save_draft' | 'record_external_response' = 'save_draft',
  evidence: string | null = null,
) {
  return runtime(actorId, role, client => client.query(`SELECT app_record_review_response(
    $1::uuid,$2::uuid,$3::uuid,$4::timestamp(3),$5::text,$6::text,$7::text,$8::text,$9::boolean,
    'synthetic-request'::text,'127.0.0.1'::text,'reputation-test'::text) AS id`, [
    ids.tenant, actorId, review.id, review.updatedAt, action, 'Synthetic response',
    'Reviewed by authorized staff', evidence, action === 'record_external_response',
  ]));
}

beforeAll(async () => {
  if (!pool) return;
  await pool.query(`
    DROP TRIGGER IF EXISTS "Review_response_mutation_fence" ON "Review";
    DROP TRIGGER IF EXISTS "Review_terminal_response_immutable" ON "Review";
    DROP TRIGGER IF EXISTS "ReputationLegacyIntegrityEvent_immutable" ON "ReputationLegacyIntegrityEvent";
    DROP FUNCTION IF EXISTS app_reconcile_review_response(uuid,uuid,uuid,timestamp,text,text,text,text,text);
    DROP FUNCTION IF EXISTS app_record_review_response(uuid,uuid,uuid,timestamp,text,text,text,text,boolean,text,text,text);
    DROP FUNCTION IF EXISTS app_reputation_authorized_branch(uuid,uuid);
    DROP FUNCTION IF EXISTS app_reputation_immutable_guard();
    ALTER TABLE "Review" DROP CONSTRAINT IF EXISTS "Review_patient_branch_scope_fkey";
    ALTER TABLE "ReputationCase" DROP CONSTRAINT IF EXISTS "ReputationCase_patient_branch_scope_fkey";
    ALTER TABLE "ReviewRequest" DROP CONSTRAINT IF EXISTS "ReviewRequest_patient_branch_scope_fkey";
    ALTER TABLE "Review" DROP CONSTRAINT IF EXISTS "Review_patient_branch_required_check";
    ALTER TABLE "Review" DROP CONSTRAINT IF EXISTS "Review_sourceReferenceHash_check";
    ALTER TABLE "Review" DROP CONSTRAINT IF EXISTS "Review_responseEvidence_check";
    ALTER TABLE "Review" DROP CONSTRAINT IF EXISTS "Review_responseStatus_check";
    ALTER TABLE "ReputationCase" DROP CONSTRAINT IF EXISTS "ReputationCase_workflowStatus_check";
    DROP TABLE IF EXISTS "ReputationLegacyIntegrityEvent";
    DROP INDEX IF EXISTS "Review_tenantId_responseStatus_updatedAt_idx";
    DROP INDEX IF EXISTS "Review_tenantId_platform_sourceReferenceHash_key";
    ALTER TABLE "Review" DROP COLUMN IF EXISTS "responseStatus";
    ALTER TABLE "Review" DROP COLUMN IF EXISTS "responseText";
    ALTER TABLE "Review" DROP COLUMN IF EXISTS "responseEvidenceReference";
    ALTER TABLE "Review" DROP COLUMN IF EXISTS "responseRecordedAt";
    ALTER TABLE "Review" DROP COLUMN IF EXISTS "sourceReferenceHash";
  `);
  await pool.query(`INSERT INTO "Tenant" (id,name,slug,"updatedAt") VALUES ($1::uuid,'Dirty upgrade','dirty-'||substr($1::uuid::text,1,8),now())`, [ids.tenant]);
  await pool.query(`INSERT INTO "Branch" (id,"tenantId",name,location,"updatedAt") VALUES ($1,$3,'A','A',now()),($2,$3,'B','B',now())`, [ids.branchA, ids.branchB, ids.tenant]);
  const users = [
    [ids.defaultAdmin, ids.branchA, 'ADMIN'], [ids.billing, ids.branchA, 'BILLING'],
    [ids.overrideBilling, ids.branchA, 'BILLING'], [ids.revokedAdmin, ids.branchA, 'ADMIN'],
    [ids.malformedManager, ids.branchA, 'MANAGER'], [ids.crossBranchAdmin, ids.branchB, 'ADMIN'],
  ];
  for (const [id, branchId, role] of users) {
    await pool.query(`INSERT INTO "User" (id,"tenantId","branchId",email,"displayName",role,active,"updatedAt")
      VALUES ($1,$2,$3,$4,$5,$6::"UserRole",true,now())`, [id, ids.tenant, branchId, `${id}@dirty.test`, role, role]);
  }
  await pool.query(`INSERT INTO "Patient" (id,"tenantId","branchId","firstName","lastName","updatedAt") VALUES ($1,$2,$3,'Dirty','Patient',now())`, [ids.patient, ids.tenant, ids.branchA]);
  await pool.query(`INSERT INTO "Review" (id,"tenantId","branchId","patientId",rating,text,platform,sentiment,responded,"aiDraftResponse","createdAt","updatedAt")
    VALUES ($1,$2,$3,$4,2,$5,'legacy-provider','negative',true,$6,'2026-01-02 03:04:05.123','2026-01-03 04:05:06.234')`,
  [ids.dirtyReview, ids.tenant, ids.branchB, ids.patient, `Legacy review ${phiNeedle}`, `Legacy response ${phiNeedle}`]);
  await pool.query(`INSERT INTO "ReputationCase" (id,"tenantId","branchId","patientId","badReviewRisk","complaintCategory","unresolvedComplaint","workflowStatus","recoveryWorkflow","suggestedReply","npsScore","publicTrend","updatedAt")
    VALUES ($1,$2,$3,$4,70,'service','legacy complaint','invented-open-state','review','reply',3,'stored','2026-01-03 04:05:06.234')`, [ids.dirtyCase, ids.tenant, ids.branchB, ids.patient]);
  await pool.query(`INSERT INTO "ReputationCase" (id,"tenantId","branchId","patientId","badReviewRisk","complaintCategory","unresolvedComplaint","workflowStatus","recoveryWorkflow","suggestedReply","npsScore","publicTrend","updatedAt")
    VALUES ($1,$2,$3,$4,30,'service','normalizable status',' OPEN ','review','reply',7,'stored','2026-01-03 04:05:06.234')`, [ids.normalizedCase, ids.tenant, ids.branchA, ids.patient]);
  await pool.query(`INSERT INTO "ReviewRequest" (id,"tenantId","branchId","patientId",channel,"requestType",status,message,"updatedAt")
    VALUES ($1,$2,$3,$4,'SMS','legacy','PENDING','legacy request','2026-01-03 04:05:06.234')`, [ids.dirtyRequest, ids.tenant, ids.branchB, ids.patient]);
  await pool.query(migrationSql);
});

afterAll(async () => { await pool?.end(); });

describe.runIf(Boolean(pool))('reputation dirty-upgrade and database security boundary', () => {
  it('records bounded minimized receipts and converts ambiguous responded rows into active reconciliation work', async () => {
    const receipts = await pool!.query<{ issueCode: string; evidenceHash: string; receiptVersion: string }>(`
      SELECT "issueCode","evidenceHash","receiptVersion" FROM "ReputationLegacyIntegrityEvent"
      WHERE "tenantId"=$1 ORDER BY "resourceType","issueCode"`, [ids.tenant]);
    expect(receipts.rows).toHaveLength(6);
    expect(receipts.rows.every(row => row.receiptVersion === 'reputation-integrity-v2' && /^[0-9a-f]{64}$/.test(row.evidenceHash))).toBe(true);
    expect(JSON.stringify(receipts.rows)).not.toContain(phiNeedle);
    const review = await pool!.query(`SELECT "branchId",responded,"responseStatus","responseText","responseEvidenceReference" FROM "Review" WHERE id=$1`, [ids.dirtyReview]);
    expect(review.rows[0]).toMatchObject({
      branchId: ids.branchA, responded: false, responseStatus: 'reconciliation_required',
      responseText: `Legacy response ${phiNeedle}`, responseEvidenceReference: null,
    });
    const task = await pool!.query(`SELECT status,metadata FROM "StaffTask" WHERE "tenantId"=$1 AND metadata->>'reviewId'=$2`, [ids.tenant, ids.dirtyReview]);
    expect(task.rows).toHaveLength(1);
    expect(task.rows[0]).toMatchObject({ status: 'OPEN' });
    expect(task.rows[0].metadata).toMatchObject({ source: 'reputation_response_reconciliation', requiresStaffReconciliation: true });
    expect(JSON.stringify(task.rows[0].metadata)).not.toContain(phiNeedle);
    const reputationCase = await pool!.query(`SELECT "branchId","workflowStatus" FROM "ReputationCase" WHERE id=$1`, [ids.dirtyCase]);
    expect(reputationCase.rows[0]).toMatchObject({ branchId: ids.branchA, workflowStatus: 'legacy-quarantined' });
    const normalizedCase = await pool!.query(`SELECT "workflowStatus" FROM "ReputationCase" WHERE id=$1`, [ids.normalizedCase]);
    expect(normalizedCase.rows[0]?.workflowStatus).toBe('open');
    expect(receipts.rows.some(row => row.issueCode === 'workflow_status_normalized')).toBe(true);
    const request = await pool!.query(`SELECT "branchId" FROM "ReviewRequest" WHERE id=$1`, [ids.dirtyRequest]);
    expect(request.rows[0]?.branchId).toBe(ids.branchA);
  });

  it('binds every changed original field in the canonical receipt source without retaining raw text', () => {
    for (const field of [
      "'tenantId'", "'id'", "'branchId'", "'patientId'", "'responseStatus'", "'responded'",
      "'responseText'", "'responseEvidenceReference'", "'responseRecordedAt'", "'aiDraftResponse'",
      "'createdAt'", "'updatedAt'", "'workflowStatus'", "'canonicalPatientBranchId'",
    ]) expect(migrationSql).toContain(field);
    expect(migrationSql).toContain("encode(sha256(convert_to(r.\"responseText\",'UTF8')),'hex')");
    expect(migrationSql).toContain("encode(sha256(convert_to(r.\"aiDraftResponse\",'UTF8')),'hex')");
    expect(migrationSql).not.toContain(`Legacy response ${phiNeedle}`);
  });

  it('denies active BILLING with matching GUC/parameters and permits only exact defaults absent an override', async () => {
    const denied = await createOwnerReview();
    await expect(callResponse(ids.billing, 'BILLING', denied)).rejects.toMatchObject({ code: '42501' });
    const allowed = await createOwnerReview();
    await expect(callResponse(ids.defaultAdmin, 'ADMIN', allowed)).resolves.toBeDefined();
    const saved = await pool!.query(`SELECT "responseStatus",responded FROM "Review" WHERE id=$1`, [allowed.id]);
    expect(saved.rows[0]).toMatchObject({ responseStatus: 'draft_recorded', responded: false });
  });

  it('honors tenant RoleDefinition replacement arrays and fails closed for empty or non-array values', async () => {
    await pool!.query(`INSERT INTO "RoleDefinition" (id,"tenantId",name,"roleKey",description,permissions,"updatedAt") VALUES
      (gen_random_uuid(),$1,'Billing override','BILLING','Synthetic',$2::jsonb,now()),
      (gen_random_uuid(),$1,'Admin revoked','ADMIN','Synthetic','[]'::jsonb,now()),
      (gen_random_uuid(),$1,'Manager malformed','MANAGER','Synthetic',$3::jsonb,now())`,
    [ids.tenant, JSON.stringify(['crm:write']), JSON.stringify({ permission: 'crm:write' })]);
    const overrideAllowed = await createOwnerReview();
    await expect(callResponse(ids.overrideBilling, 'BILLING', overrideAllowed)).resolves.toBeDefined();
    await expect(callResponse(ids.revokedAdmin, 'ADMIN', await createOwnerReview())).rejects.toMatchObject({ code: '42501' });
    await expect(callResponse(ids.malformedManager, 'MANAGER', await createOwnerReview())).rejects.toMatchObject({ code: '42501' });
    await pool!.query(`UPDATE "RoleDefinition" SET permissions=NULL,"updatedAt"=now() WHERE "tenantId"=$1`, [ids.tenant]);
  });

  it('rejects actor impersonation, cross-branch mutation, internal attestation, and malformed evidence at the primitive', async () => {
    const impersonated = await createOwnerReview();
    await expect(runtime(ids.defaultAdmin, 'ADMIN', client => client.query(`SELECT app_record_review_response(
      $1::uuid,$2::uuid,$3::uuid,$4::timestamp(3),'save_draft','forged','testing impersonation',NULL,false,'req','127.0.0.1','test')`,
    [ids.tenant, ids.crossBranchAdmin, impersonated.id, impersonated.updatedAt]))).rejects.toMatchObject({ code: '42501' });
    await expect(callResponse(ids.crossBranchAdmin, 'ADMIN', impersonated)).rejects.toMatchObject({ code: '42501' });
    const internal = await createOwnerReview('internal');
    await expect(callResponse(ids.defaultAdmin, 'ADMIN', internal, 'record_external_response', 'provider_receipt:receipt-123')).rejects.toMatchObject({ code: '23514' });
    const external = await createOwnerReview('google');
    await expect(callResponse(ids.defaultAdmin, 'ADMIN', external, 'record_external_response', 'http://unsafe.example/evidence')).rejects.toMatchObject({ code: '23514' });
    await expect(callResponse(ids.defaultAdmin, 'ADMIN', external, 'record_external_response', 'https_url:https://evidence.example/receipt/123')).resolves.toBeDefined();
    const audit = await pool!.query(`SELECT metadata FROM "AuditEvent" WHERE "resourceId"=$1 AND action='review.externalResponseAttested'`, [external.id]);
    expect(audit.rows[0]?.metadata).toMatchObject({
      evidenceKind: 'https_url', externalPublicationPerformed: false,
      providerVerificationPerformed: false, attestationRecorded: true,
    });
    expect(JSON.stringify(audit.rows[0]?.metadata)).not.toContain('https://evidence.example');
  });

  it('reconciles fail-closed legacy work atomically and closes its governed task', async () => {
    const before = await pool!.query<{ updatedAt: Date }>(`SELECT "updatedAt" FROM "Review" WHERE id=$1`, [ids.dirtyReview]);
    await runtime(ids.defaultAdmin, 'ADMIN', client => client.query(`SELECT app_reconcile_review_response(
      $1::uuid,$2::uuid,$3::uuid,$4::timestamp(3),'restore_as_draft','Legacy evidence reviewed',
      'reconcile-request','127.0.0.1','reputation-test')`, [ids.tenant, ids.defaultAdmin, ids.dirtyReview, before.rows[0]!.updatedAt]));
    const review = await pool!.query(`SELECT responded,"responseStatus" FROM "Review" WHERE id=$1`, [ids.dirtyReview]);
    expect(review.rows[0]).toMatchObject({ responded: false, responseStatus: 'draft_recorded' });
    const task = await pool!.query(`SELECT status,metadata FROM "StaffTask" WHERE "tenantId"=$1 AND metadata->>'reviewId'=$2`, [ids.tenant, ids.dirtyReview]);
    expect(task.rows[0]).toMatchObject({ status: 'COMPLETED' });
    expect(task.rows[0].metadata).toMatchObject({ requiresStaffReconciliation: false, resolution: 'restore_as_draft' });
    const audit = await pool!.query(`SELECT count(*)::int count FROM "AuditEvent" WHERE "resourceId"=$1 AND action='review.responseReconciled'`, [ids.dirtyReview]);
    expect(audit.rows[0]?.count).toBe(1);
  });

  it('denies direct runtime INSERT, UPDATE, and DELETE bypasses', async () => {
    const forgedId = randomUUID();
    const attempts = [
      { sql: `INSERT INTO "Review" (id,"tenantId","branchId",rating,text,platform,sentiment,responded,"responseStatus","responseText","aiDraftResponse","responseEvidenceReference","responseRecordedAt","updatedAt") VALUES ($3,$1,$2,5,'forged','external','positive',true,'external_response_attested','forged','forged','provider_receipt:fake',now(),now())`, params: [ids.tenant, ids.branchA, forgedId] },
      { sql: `UPDATE "Review" SET text='tampered' WHERE id=$2 AND "tenantId"=$1`, params: [ids.tenant, ids.dirtyReview] },
      { sql: `DELETE FROM "Review" WHERE id=$2 AND "tenantId"=$1`, params: [ids.tenant, ids.dirtyReview] },
    ];
    for (const attempt of attempts) {
      await expect(runtime(ids.defaultAdmin, 'ADMIN', client => client.query(attempt.sql, attempt.params))).rejects.toMatchObject({ code: '42501' });
    }
    expect((await pool!.query(`SELECT count(*)::int count FROM "Review" WHERE id=$1`, [forgedId])).rows[0]?.count).toBe(0);
  });

  it('fails before DDL when the rejected legacy migration identity is recorded as applied', async () => {
    const legacyId = randomUUID();
    await pool!.query(`INSERT INTO _prisma_migrations
      (id,checksum,finished_at,migration_name,started_at,applied_steps_count)
      VALUES($1,$2,clock_timestamp(),'20260801150000_reputation_lifecycle_integrity',clock_timestamp(),1)`,
    [legacyId, 'd'.repeat(64)]);
    try {
      await expect(pool!.query(migrationSql)).rejects.toMatchObject({
        code: '55000',
        message: expect.stringContaining('do not edit _prisma_migrations'),
      });
    } finally {
      await pool!.query(`DELETE FROM _prisma_migrations WHERE id=$1`, [legacyId]);
    }
    expect(migrationSql).toContain('execute a reviewed convergence migration/runbook before retrying');
  });
});
