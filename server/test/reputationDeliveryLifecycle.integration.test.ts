import { createHash, randomUUID } from 'node:crypto';
import { Pool, type PoolClient } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const ownerUrl = process.env.SYNTHETIC_DATABASE_URL;
const runtimeUrl = process.env.DATABASE_URL;
const workerUrl = process.env.WORKER_DATABASE_URL;
const webhookUrl = process.env.WEBHOOK_DATABASE_URL;
const appMemberUrl = process.env.RLS_APP_MEMBER_DATABASE_URL;
const enabled = Boolean(ownerUrl && runtimeUrl && workerUrl && webhookUrl && appMemberUrl && process.env.RLS_DISPOSABLE_DB);
const suite = enabled ? describe.sequential : describe.skip;
const owner = enabled ? new Pool({ connectionString: ownerUrl, max: 4 }) : null;
const runtimePool = enabled ? new Pool({ connectionString: runtimeUrl, max: 4 }) : null;
const workerPool = enabled ? new Pool({ connectionString: workerUrl, max: 4 }) : null;
const webhookPool = enabled ? new Pool({ connectionString: webhookUrl, max: 2 }) : null;
const appMemberPool = enabled ? new Pool({ connectionString: appMemberUrl, max: 2 }) : null;

const ids = { tenant: randomUUID(), branch: randomUUID(), actor: randomUUID(), patient: randomUUID(), request: randomUUID() };
const phone = '+15555550123';
const destinationHash = createHash('sha256').update('keyed-destination-fixture').digest('hex');
const contentHash = createHash('sha256').update('keyed-content-fixture').digest('hex');
const queueKey = createHash('sha256').update('queue-fixture').digest('hex');

async function context<T>(pool: Pool, source: 'request' | 'worker' | 'webhook', callback: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const actor = source === 'request' ? ids.actor : `${source}:review-delivery-test`;
    const role = source === 'request' ? 'ADMIN' : source.toUpperCase();
    await client.query(`SELECT set_config('app.current_tenant_id',$1,true),set_config('app.current_actor_id',$2,true),
      set_config('app.current_actor_role',$3,true),set_config('app.current_context_source',$4,true)`, [ids.tenant, actor, role, source]);
    const result = await callback(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally { client.release(); }
}

async function queue(requestId: string, updatedAt: Date, key = queueKey, hash = destinationHash, pool = runtimePool!) {
  return context(pool, 'request', async client => {
    const result = await client.query<{ result: { id: string; state: string; created: boolean } }>(`SELECT app_queue_review_request_delivery(
      $1::uuid,$2::uuid,$3::uuid,$4::timestamp,'twilio',$5,$6,$7,'staff_dispatch_authorized','request','127.0.0.1','test') AS result`,
    [ids.tenant, ids.actor, requestId, updatedAt, key, hash, contentHash]);
    return result.rows[0]!.result;
  });
}

async function providerCallback(intentId: string, providerMessageId: string, status: 'accepted' | 'sent' | 'delivered' | 'failed') {
  const payloadHash = createHash('sha256').update(`${intentId}:${status}`).digest('hex');
  return context(webhookPool!, 'webhook', client => client.query<{ result: string }>(`SELECT app_record_review_request_callback(
    $1,$2,'twilio','AC1234567890123456',$3,$4,$5,$6,'request','127.0.0.1','test') AS result`,
  [ids.tenant, intentId, `${providerMessageId}:${status}`, providerMessageId, payloadHash, status]));
}

async function createPendingRequest(message: string): Promise<{ id: string; updatedAt: Date }> {
  const id = randomUUID();
  const inserted = await owner!.query<{ updatedAt: Date }>(`INSERT INTO "ReviewRequest"(id,"tenantId","branchId","patientId",channel,
    "requestType",status,message,"updatedAt") VALUES($1,$2,$3,$4,'SMS','post_visit','PENDING',$5,clock_timestamp()) RETURNING "updatedAt"`,
  [id, ids.tenant, ids.branch, ids.patient, message]);
  return { id, updatedAt: inserted.rows[0]!.updatedAt };
}

async function submitRequest(requestId: string, updatedAt: Date, key: string, providerMessageId: string) {
  const queued = await queue(requestId, updatedAt, createHash('sha256').update(key).digest('hex'));
  let attemptId = '';
  await context(workerPool!, 'worker', async client => {
    await client.query(`SELECT app_claim_review_request_delivery($1,$2,$3,$4,$5)`,
      [ids.tenant, queued.id, phone, destinationHash, contentHash]);
    const attempt = await client.query<{ id: string }>(`SELECT app_claim_review_request_provider_attempt($1,$2,$3) AS id`,
      [ids.tenant, queued.id, createHash('sha256').update(`${key}:attempt`).digest('hex')]);
    attemptId = attempt.rows[0]!.id;
  });
  await context(workerPool!, 'worker', async client => {
    expect((await client.query<{ authorized: boolean }>(`SELECT app_authorize_review_request_provider_io($1,$2,$3,$4,$5,$6) AS authorized`,
      [ids.tenant, queued.id, attemptId, phone, destinationHash, contentHash])).rows[0]?.authorized).toBe(true);
    expect((await client.query<{ state: string }>(`SELECT app_complete_review_request_attempt($1,$2,$3,'submitted',$4,NULL) AS state`,
      [ids.tenant, queued.id, attemptId, providerMessageId])).rows[0]?.state).toBe('submitted');
  });
  return { intentId: queued.id, attemptId };
}

async function prepareClaimedRequest(message: string, key: string) {
  const request = await createPendingRequest(message);
  const queued = await queue(request.id, request.updatedAt, createHash('sha256').update(key).digest('hex'));
  let attemptId = '';
  await context(workerPool!, 'worker', async client => {
    expect((await client.query<{ id: string }>(`SELECT app_claim_review_request_delivery($1,$2,$3,$4,$5) AS id`,
      [ids.tenant, queued.id, phone, destinationHash, contentHash])).rows[0]?.id).toBe(queued.id);
    const attempt = await client.query<{ id: string }>(`SELECT app_claim_review_request_provider_attempt($1,$2,$3) AS id`,
      [ids.tenant, queued.id, createHash('sha256').update(`${key}:attempt`).digest('hex')]);
    attemptId = attempt.rows[0]!.id;
  });
  return { intentId: queued.id, attemptId };
}

async function waitForDatabaseBlock(blockedPid: number, blockerPid: number): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const result = await owner!.query<{ blocked: boolean }>(
      `SELECT $2::int = ANY(pg_blocking_pids($1::int)) AS blocked`, [blockedPid, blockerPid],
    );
    if (result.rows[0]?.blocked) return;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  throw new Error(`database backend ${blockedPid} never blocked behind ${blockerPid}`);
}

async function expectBackendAdvisoryLock(backendPid: number, key: string): Promise<void> {
  const result = await owner!.query<{ held: boolean }>(`SELECT EXISTS(
    SELECT 1 FROM pg_locks l WHERE l.pid=$1 AND l.locktype='advisory' AND l.granted
      AND l.classid::bigint=((hashtextextended($2,0)>>32)&4294967295::bigint)
      AND l.objid::bigint=(hashtextextended($2,0)&4294967295::bigint)
  ) AS held`, [backendPid, key]);
  expect(result.rows[0]?.held).toBe(true);
}

async function waitForConsentExpiry(evidenceId: string): Promise<void> {
  for (let attempt = 0; attempt < 1000; attempt += 1) {
    const result = await owner!.query<{ reached: boolean }>(
      `SELECT clock_timestamp()::timestamp>="expiresAt" AS reached
         FROM "CampaignConsentEvidenceEvent" WHERE id=$1`, [evidenceId],
    );
    if (result.rows[0]?.reached) return;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  throw new Error(`database clock never reached consent expiry for ${evidenceId}`);
}

beforeAll(async () => {
  if (!enabled) return;
  await owner!.query(`INSERT INTO "Tenant"(id,name,slug,status,"updatedAt") VALUES($1,'Review delivery test',$2,'active',now())`,
    [ids.tenant, `review-${ids.tenant.slice(0, 8)}`]);
  await owner!.query(`INSERT INTO "Branch"(id,"tenantId",name,location,active,"updatedAt") VALUES($1,$2,'Main','Test',true,now())`, [ids.branch, ids.tenant]);
  await owner!.query(`INSERT INTO "User"(id,"tenantId","branchId",email,"displayName",role,active,"updatedAt")
    VALUES($1,$2,$3,$4,'Admin','ADMIN',true,now())`, [ids.actor, ids.tenant, ids.branch, `${ids.actor}@test.local`]);
  await owner!.query(`INSERT INTO "Patient"(id,"tenantId","branchId","firstName","lastName",phone,tags,"updatedAt")
    VALUES($1,$2,$3,'Review','Patient',$4,'{}',now())`, [ids.patient, ids.tenant, ids.branch, phone]);
  await owner!.query(`INSERT INTO "CampaignConsentEvidenceEvent"(id,"tenantId","patientId",channel,purpose,granted,
    "policyVersion","disclosureTextHash","evidenceReference","captureMethod",source,"actorUserId",jurisdiction)
    VALUES(gen_random_uuid(),$1,$2,'sms','REPUTATION_REVIEW_REQUEST',true,'v1',$3,'consent:REVIEWTEST123','written','patient_written',$4,'US')`,
  [ids.tenant, ids.patient, 'a'.repeat(64), ids.actor]);
  await owner!.query(`INSERT INTO "ReviewRequest"(id,"tenantId","branchId","patientId",channel,"requestType",status,message,"updatedAt")
    VALUES($1,$2,$3,$4,'SMS','post_visit','PENDING','Please tell us about your visit.',clock_timestamp())`,
  [ids.request, ids.tenant, ids.branch, ids.patient]);
});

afterAll(async () => {
  await Promise.all([owner?.end(), runtimePool?.end(), workerPool?.end(), webhookPool?.end(), appMemberPool?.end()]);
});

suite('review request delivery database lifecycle', () => {
  let intentId: string;
  let attemptId: string;
  const providerMessageId = 'SM1234567890123456';

  it('queues, claims, final-authorizes, submits, and accepts a signed-ingress callback state transition', async () => {
    const request = await owner!.query<{ updatedAt: Date }>(`SELECT "updatedAt" FROM "ReviewRequest" WHERE id=$1`, [ids.request]);
    // A production-shaped direct LOGIN inheriting app_rls must be able to use
    // the governed SECURITY DEFINER primitive while row triggers remain closed.
    const queued = await queue(ids.request, request.rows[0]!.updatedAt, queueKey, destinationHash, appMemberPool!);
    expect(queued).toMatchObject({ state: 'QUEUED', created: true });
    intentId = queued.id;
    await context(workerPool!, 'worker', async client => {
      const claimed = await client.query<{ id: string }>(`SELECT app_claim_review_request_delivery($1,$2,$3,$4,$5) AS id`,
        [ids.tenant, intentId, phone, destinationHash, contentHash]);
      expect(claimed.rows[0]?.id).toBe(intentId);
      const attemptKey = createHash('sha256').update('attempt-1').digest('hex');
      const attempt = await client.query<{ id: string }>(`SELECT app_claim_review_request_provider_attempt($1,$2,$3) AS id`,
        [ids.tenant, intentId, attemptKey]);
      attemptId = attempt.rows[0]!.id;
    });
    await context(workerPool!, 'worker', async client => {
      const authorized = await client.query<{ authorized: boolean }>(`SELECT app_authorize_review_request_provider_io($1,$2,$3,$4,$5,$6) AS authorized`,
        [ids.tenant, intentId, attemptId, phone, destinationHash, contentHash]);
      expect(authorized.rows[0]?.authorized).toBe(true);
      const completed = await client.query<{ state: string }>(`SELECT app_complete_review_request_attempt($1,$2,$3,'submitted',$4,NULL) AS state`,
        [ids.tenant, intentId, attemptId, providerMessageId]);
      expect(completed.rows[0]?.state).toBe('submitted');
    });
    const submitted = await owner!.query(`SELECT i.state,i."submittedAt",r.status,r."sentAt"
      FROM "ReviewRequestDeliveryIntent" i JOIN "ReviewRequest" r ON r.id=i."reviewRequestId" WHERE i.id=$1`, [intentId]);
    expect(submitted.rows[0]).toMatchObject({ state: 'SUBMITTED', status: 'SUBMITTED', sentAt: null });
    expect(submitted.rows[0]?.submittedAt).toBeInstanceOf(Date);
    expect((await providerCallback(intentId, providerMessageId, 'accepted')).rows[0]?.result).toBe('claimed');
    expect((await providerCallback(intentId, providerMessageId, 'sent')).rows[0]?.result).toBe('claimed');
    const stillSubmitted = await owner!.query(`SELECT i.state,r.status,r."sentAt"
      FROM "ReviewRequestDeliveryIntent" i JOIN "ReviewRequest" r ON r.id=i."reviewRequestId" WHERE i.id=$1`, [intentId]);
    expect(stillSubmitted.rows[0]).toMatchObject({ state: 'SUBMITTED', status: 'SUBMITTED', sentAt: null });
    const callback = await providerCallback(intentId, providerMessageId, 'delivered');
    expect(callback.rows[0]?.result).toBe('claimed');
    const state = await owner!.query(`SELECT i.state,r.status,r."sentAt" FROM "ReviewRequestDeliveryIntent" i JOIN "ReviewRequest" r ON r.id=i."reviewRequestId" WHERE i.id=$1`, [intentId]);
    expect(state.rows[0]).toMatchObject({ state: 'DELIVERED', status: 'DELIVERED' });
    expect(state.rows[0]?.sentAt).toBeInstanceOf(Date);
  });

  it('keeps failed provider delivery retry state free of a false delivery timestamp', async () => {
    const request = await createPendingRequest('Failure callback truthfulness request.');
    const providerId = 'SMFAILURETEST123456';
    const submitted = await submitRequest(request.id, request.updatedAt, 'failure-truth', providerId);
    expect((await providerCallback(submitted.intentId, providerId, 'failed')).rows[0]?.result).toBe('claimed');
    const state = await owner!.query(`SELECT i.state,r.status,r."sentAt" FROM "ReviewRequestDeliveryIntent" i
      JOIN "ReviewRequest" r ON r.id=i."reviewRequestId" WHERE i.id=$1`, [submitted.intentId]);
    expect(state.rows[0]).toMatchObject({ state: 'RETRY_PENDING', status: 'QUEUED', sentAt: null });
  });

  it('sets confirmed delivery time when a late delivered callback reconciles a stale SUBMITTED DLQ', async () => {
    const request = await createPendingRequest('Late callback truthfulness request.');
    const providerId = 'SMLATECALLBACK123456';
    const submitted = await submitRequest(request.id, request.updatedAt, 'late-delivery', providerId);
    await owner!.query(`UPDATE "ReviewRequestDeliveryIntent" SET "submittedAt"=now()-interval '25 hours' WHERE id=$1`, [submitted.intentId]);
    const reconciled = await context(workerPool!, 'worker', client => client.query<{ count: number }>(
      `SELECT app_reconcile_stale_review_request_claims($1) AS count`, [ids.tenant]));
    expect(reconciled.rows[0]?.count).toBeGreaterThanOrEqual(1);
    const dlq = await owner!.query(`SELECT i.state,r.status,r."sentAt" FROM "ReviewRequestDeliveryIntent" i
      JOIN "ReviewRequest" r ON r.id=i."reviewRequestId" WHERE i.id=$1`, [submitted.intentId]);
    expect(dlq.rows[0]).toMatchObject({ state: 'DLQ', status: 'DLQ', sentAt: null });
    expect((await providerCallback(submitted.intentId, providerId, 'delivered')).rows[0]?.result).toBe('claimed');
    const delivered = await owner!.query(`SELECT i.state,r.status,r."sentAt" FROM "ReviewRequestDeliveryIntent" i
      JOIN "ReviewRequest" r ON r.id=i."reviewRequestId" WHERE i.id=$1`, [submitted.intentId]);
    expect(delivered.rows[0]).toMatchObject({ state: 'DELIVERED', status: 'DELIVERED' });
    expect(delivered.rows[0]?.sentAt).toBeInstanceOf(Date);
  });

  it('returns persisted terminal replay state and rejects an idempotency binding collision', async () => {
    const request = await owner!.query<{ updatedAt: Date }>(`SELECT "updatedAt" FROM "ReviewRequest" WHERE id=$1`, [ids.request]);
    const replay = await queue(ids.request, request.rows[0]!.updatedAt);
    expect(replay).toMatchObject({ id: intentId, state: 'DELIVERED', created: false });
    await expect(queue(ids.request, request.rows[0]!.updatedAt, queueKey, 'c'.repeat(64))).rejects.toMatchObject({ code: '23505' });
  });

  it('serializes simultaneous first queue calls into one creation and one replay', async () => {
    const requestId = randomUUID();
    const inserted = await owner!.query<{ updatedAt: Date }>(`INSERT INTO "ReviewRequest"(id,"tenantId","branchId","patientId",channel,
      "requestType",status,message,"updatedAt") VALUES($1,$2,$3,$4,'SMS','post_visit','PENDING','Concurrent review request.',clock_timestamp()) RETURNING "updatedAt"`,
    [requestId, ids.tenant, ids.branch, ids.patient]);
    const key = createHash('sha256').update('concurrent-queue').digest('hex');
    const results = await Promise.all([
      queue(requestId, inserted.rows[0]!.updatedAt, key),
      queue(requestId, inserted.rows[0]!.updatedAt, key),
    ]);
    expect(results.filter(result => result.created)).toHaveLength(1);
    expect(results.filter(result => !result.created)).toHaveLength(1);
    expect(new Set(results.map(result => result.id)).size).toBe(1);
  });

  it('uses one destination-first lock order so concurrent suppression wins without deadlock or provider authorization', async () => {
    const requestId = randomUUID();
    const inserted = await owner!.query<{ updatedAt: Date }>(`INSERT INTO "ReviewRequest"(id,"tenantId","branchId","patientId",channel,
      "requestType",status,message,"updatedAt") VALUES($1,$2,$3,$4,'SMS','post_visit','PENDING','Lock-order review request.',clock_timestamp()) RETURNING "updatedAt"`,
    [requestId, ids.tenant, ids.branch, ids.patient]);
    const key = createHash('sha256').update('lock-order-queue').digest('hex');
    const queued = await queue(requestId, inserted.rows[0]!.updatedAt, key);
    let raceAttemptId = '';
    await context(workerPool!, 'worker', async client => {
      await client.query(`SELECT app_claim_review_request_delivery($1,$2,$3,$4,$5)`,
        [ids.tenant, queued.id, phone, destinationHash, contentHash]);
      const attempt = await client.query<{ id: string }>(`SELECT app_claim_review_request_provider_attempt($1,$2,$3) AS id`,
        [ids.tenant, queued.id, createHash('sha256').update('lock-order-attempt').digest('hex')]);
      raceAttemptId = attempt.rows[0]!.id;
    });
    const suppressionClient = await owner!.connect();
    try {
      await suppressionClient.query('BEGIN');
      const rawHash = createHash('sha256').update(phone).digest('hex');
      await suppressionClient.query(`INSERT INTO "CampaignDestinationSuppression"(id,"tenantId",channel,"destinationHash",reason,active,"updatedAt")
        VALUES(gen_random_uuid(),$1,'sms',$2,'concurrent_dnc_test',true,now())`, [ids.tenant, rawHash]);
      const authorization = context(workerPool!, 'worker', client => client.query<{ authorized: boolean }>(
        `SELECT app_authorize_review_request_provider_io($1,$2,$3,$4,$5,$6) AS authorized`,
        [ids.tenant, queued.id, raceAttemptId, phone, destinationHash, contentHash],
      ));
      await new Promise(resolve => setTimeout(resolve, 50));
      await suppressionClient.query('COMMIT');
      await expect(authorization).resolves.toMatchObject({ rows: [{ authorized: false }] });
      await owner!.query(`DELETE FROM "CampaignDestinationSuppression" WHERE "tenantId"=$1 AND "destinationHash"=$2`, [ids.tenant, rawHash]);
    } finally {
      await suppressionClient.query('ROLLBACK').catch(() => undefined);
      suppressionClient.release();
    }
  });

  it('serializes a revocation that reads the old phone with final authorization on the concurrently changed phone', async () => {
    const racePatientId = randomUUID();
    const oldPhone = '+15555550771';
    const newPhone = '+15555550772';
    await owner!.query(`INSERT INTO "Patient"(id,"tenantId","branchId","firstName","lastName",phone,tags,"updatedAt")
      VALUES($1,$2,$3,'Phone','Race',$4,'{}',clock_timestamp())`, [racePatientId, ids.tenant, ids.branch, oldPhone]);
    await owner!.query(`INSERT INTO "CampaignConsentEvidenceEvent"(id,"tenantId","patientId",channel,purpose,granted,
      "policyVersion","disclosureTextHash","evidenceReference","captureMethod",source,"actorUserId",jurisdiction)
      VALUES(gen_random_uuid(),$1,$2,'sms','REPUTATION_REVIEW_REQUEST',true,'v1',$3,
        'consent:PHONERACE123','written','patient_written',$4,'US')`,
    [ids.tenant, racePatientId, 'b'.repeat(64), ids.actor]);
    const requestId = randomUUID();
    const request = await owner!.query<{ updatedAt: Date }>(`INSERT INTO "ReviewRequest"(id,"tenantId","branchId","patientId",channel,
      "requestType",status,message,"updatedAt") VALUES($1,$2,$3,$4,'SMS','post_visit','PENDING',
      'Phone change revocation race request.',clock_timestamp()) RETURNING "updatedAt"`,
    [requestId, ids.tenant, ids.branch, racePatientId]);
    const queued = await queue(requestId, request.rows[0]!.updatedAt,
      createHash('sha256').update('phone-change-race').digest('hex'));
    let raceAttemptId = '';
    await context(workerPool!, 'worker', async client => {
      expect((await client.query<{ id: string }>(`SELECT app_claim_review_request_delivery($1,$2,$3,$4,$5) AS id`,
        [ids.tenant, queued.id, oldPhone, destinationHash, contentHash])).rows[0]?.id).toBe(queued.id);
      raceAttemptId = (await client.query<{ id: string }>(`SELECT app_claim_review_request_provider_attempt($1,$2,$3) AS id`,
        [ids.tenant, queued.id, createHash('sha256').update('phone-change-race-attempt').digest('hex')])).rows[0]!.id;
    });

    const phoneClient = await owner!.connect();
    const revokeClient = await owner!.connect();
    const workerClient = await workerPool!.connect();
    let phoneCommitted = false;
    let revokeCommitted = false;
    let workerFinished = false;
    try {
      await phoneClient.query('BEGIN');
      const phonePid = (await phoneClient.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]!.pid;
      await phoneClient.query(`UPDATE "Patient" SET phone=$1,"updatedAt"=clock_timestamp()
        WHERE "tenantId"=$2 AND id=$3`, [newPhone, ids.tenant, racePatientId]);
      expect((await owner!.query<{ phone: string }>(`SELECT phone FROM "Patient" WHERE id=$1`, [racePatientId])).rows[0]?.phone).toBe(oldPhone);

      await revokeClient.query('BEGIN');
      const revokePid = (await revokeClient.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]!.pid;
      await revokeClient.query(`INSERT INTO "ConsentEvent"(id,"tenantId","patientId",purpose,granted,source,"occurredAt")
        VALUES(gen_random_uuid(),$1,$2,'MARKETING',false,'patient_request',clock_timestamp())`, [ids.tenant, racePatientId]);
      const oldRawHash = createHash('sha256').update(oldPhone).digest('hex');
      await expectBackendAdvisoryLock(revokePid, `crm-destination:${ids.tenant}:sms:${oldRawHash}`);
      await expectBackendAdvisoryLock(revokePid, `receptionist-suppression:patient:${ids.tenant}:${racePatientId}`);

      await workerClient.query('BEGIN');
      await workerClient.query(`SELECT set_config('app.current_tenant_id',$1,true),
        set_config('app.current_actor_id','worker:phone-race',true),set_config('app.current_actor_role','WORKER',true),
        set_config('app.current_context_source','worker',true)`, [ids.tenant]);
      const workerPid = (await workerClient.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]!.pid;
      const authorization = workerClient.query<{ authorized: boolean }>(
        `SELECT app_authorize_review_request_provider_io($1,$2,$3,$4,$5,$6) AS authorized`,
        [ids.tenant, queued.id, raceAttemptId, newPhone, destinationHash, contentHash],
      );
      await waitForDatabaseBlock(workerPid, revokePid);
      await revokeClient.query('COMMIT');
      revokeCommitted = true;
      await waitForDatabaseBlock(workerPid, phonePid);
      await phoneClient.query('COMMIT');
      phoneCommitted = true;
      await expect(authorization).resolves.toMatchObject({ rows: [{ authorized: false }] });
      await workerClient.query('COMMIT');
      workerFinished = true;
    } finally {
      if (!phoneCommitted) await phoneClient.query('ROLLBACK').catch(() => undefined);
      if (!revokeCommitted) await revokeClient.query('ROLLBACK').catch(() => undefined);
      if (!workerFinished) await workerClient.query('ROLLBACK').catch(() => undefined);
      phoneClient.release();
      revokeClient.release();
      workerClient.release();
    }
  });

  it('refreshes the authorization clock after lock waits and rejects consent that expires while blocked', async () => {
    const expiryPatientId = randomUUID();
    const expiryPhone = '+15555550781';
    await owner!.query(`INSERT INTO "Patient"(id,"tenantId","branchId","firstName","lastName",phone,tags,"updatedAt")
      VALUES($1,$2,$3,'Expiry','Race',$4,'{}',clock_timestamp())`, [expiryPatientId, ids.tenant, ids.branch, expiryPhone]);
    const evidence = await owner!.query<{ id: string }>(`INSERT INTO "CampaignConsentEvidenceEvent"(id,"tenantId","patientId",
      channel,purpose,granted,"policyVersion","disclosureTextHash","evidenceReference","captureMethod",source,
      "actorUserId",jurisdiction,"expiresAt") VALUES(gen_random_uuid(),$1,$2,'sms','REPUTATION_REVIEW_REQUEST',true,
      'v1',$3,'consent:EXPIRYRACE123','written','patient_written',$4,'US',clock_timestamp()+interval '3 seconds')
      RETURNING id`, [ids.tenant, expiryPatientId, 'e'.repeat(64), ids.actor]);
    const requestId = randomUUID();
    const request = await owner!.query<{ updatedAt: Date }>(`INSERT INTO "ReviewRequest"(id,"tenantId","branchId","patientId",channel,
      "requestType",status,message,"updatedAt") VALUES($1,$2,$3,$4,'SMS','post_visit','PENDING',
      'Expiring consent lock-wait request.',clock_timestamp()) RETURNING "updatedAt"`,
    [requestId, ids.tenant, ids.branch, expiryPatientId]);
    const queued = await queue(requestId, request.rows[0]!.updatedAt,
      createHash('sha256').update('expiry-lock-race').digest('hex'));
    let expiryAttemptId = '';
    await context(workerPool!, 'worker', async client => {
      expect((await client.query<{ id: string }>(`SELECT app_claim_review_request_delivery($1,$2,$3,$4,$5) AS id`,
        [ids.tenant, queued.id, expiryPhone, destinationHash, contentHash])).rows[0]?.id).toBe(queued.id);
      expiryAttemptId = (await client.query<{ id: string }>(`SELECT app_claim_review_request_provider_attempt($1,$2,$3) AS id`,
        [ids.tenant, queued.id, createHash('sha256').update('expiry-lock-race-attempt').digest('hex')])).rows[0]!.id;
    });

    const fenceClient = await owner!.connect();
    const workerClient = await workerPool!.connect();
    let fenceCommitted = false;
    let workerFinished = false;
    try {
      await fenceClient.query('BEGIN');
      const fencePid = (await fenceClient.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]!.pid;
      await fenceClient.query(`SELECT pg_advisory_xact_lock(hashtextextended($1,0))`,
        [`receptionist-suppression:patient:${ids.tenant}:${expiryPatientId}`]);
      await workerClient.query('BEGIN');
      await workerClient.query(`SELECT set_config('app.current_tenant_id',$1,true),
        set_config('app.current_actor_id','worker:expiry-race',true),set_config('app.current_actor_role','WORKER',true),
        set_config('app.current_context_source','worker',true)`, [ids.tenant]);
      await workerClient.query(`SET LOCAL lock_timeout='10s'`);
      const workerPid = (await workerClient.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]!.pid;
      const authorization = workerClient.query<{ authorized: boolean }>(
        `SELECT app_authorize_review_request_provider_io($1,$2,$3,$4,$5,$6) AS authorized`,
        [ids.tenant, queued.id, expiryAttemptId, expiryPhone, destinationHash, contentHash],
      );
      await waitForDatabaseBlock(workerPid, fencePid);
      await waitForConsentExpiry(evidence.rows[0]!.id);
      await fenceClient.query('COMMIT');
      fenceCommitted = true;
      await expect(authorization).resolves.toMatchObject({ rows: [{ authorized: false }] });
      await workerClient.query('COMMIT');
      workerFinished = true;
    } finally {
      if (!fenceCommitted) await fenceClient.query('ROLLBACK').catch(() => undefined);
      if (!workerFinished) await workerClient.query('ROLLBACK').catch(() => undefined);
      fenceClient.release();
      workerClient.release();
    }
  }, 15_000);

  it('bounds claim lock contention and rolls back without creating a delivery attempt', async () => {
    const request = await createPendingRequest('Bounded claim contention request.');
    const queued = await queue(request.id, request.updatedAt,
      createHash('sha256').update('bounded-claim-lock').digest('hex'));
    const fenceClient = await owner!.connect();
    const workerClient = await workerPool!.connect();
    let fenceCommitted = false;
    try {
      await fenceClient.query('BEGIN');
      await fenceClient.query(`SELECT pg_advisory_xact_lock(hashtextextended($1,0))`,
        [`receptionist-suppression:patient:${ids.tenant}:${ids.patient}`]);
      await workerClient.query('BEGIN');
      await workerClient.query(`SELECT set_config('app.current_tenant_id',$1,true),
        set_config('app.current_actor_id','worker:lock-timeout',true),set_config('app.current_actor_role','WORKER',true),
        set_config('app.current_context_source','worker',true)`, [ids.tenant]);
      await workerClient.query(`SET LOCAL lock_timeout='100ms'`);
      await expect(workerClient.query(`SELECT app_claim_review_request_delivery($1,$2,$3,$4,$5)`,
        [ids.tenant, queued.id, phone, destinationHash, contentHash])).rejects.toMatchObject({ code: '55P03' });
      await workerClient.query('ROLLBACK');
      await fenceClient.query('COMMIT');
      fenceCommitted = true;
      const truth = await owner!.query<{ state: string; attemptCount: number; attempts: number }>(`SELECT i.state,
        i."attemptCount",(SELECT count(*)::int FROM "CampaignProviderIntent" a
          WHERE a."reviewRequestDeliveryIntentId"=i.id) AS attempts
        FROM "ReviewRequestDeliveryIntent" i WHERE i.id=$1`, [queued.id]);
      expect(truth.rows[0]).toMatchObject({ state: 'QUEUED', attemptCount: 0, attempts: 0 });
    } finally {
      await workerClient.query('ROLLBACK').catch(() => undefined);
      if (!fenceCommitted) await fenceClient.query('ROLLBACK').catch(() => undefined);
      fenceClient.release();
      workerClient.release();
    }
  });

  it('serializes MARKETING revocation behind provider I/O and rejects every later authorization without deadlock', async () => {
    const first = await prepareClaimedRequest('Marketing fence first request.', 'marketing-fence-first');
    const later = await prepareClaimedRequest('Marketing fence later request.', 'marketing-fence-later');
    const workerClient = await workerPool!.connect();
    const revokeClient = await owner!.connect();
    let workerCommitted = false;
    let revokeCommitted = false;
    try {
      await workerClient.query('BEGIN');
      await workerClient.query(`SELECT set_config('app.current_tenant_id',$1,true),
        set_config('app.current_actor_id','worker:marketing-fence',true),set_config('app.current_actor_role','WORKER',true),
        set_config('app.current_context_source','worker',true)`, [ids.tenant]);
      const workerPid = (await workerClient.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]!.pid;
      const authorized = await workerClient.query<{ authorized: boolean }>(
        `SELECT app_authorize_review_request_provider_io($1,$2,$3,$4,$5,$6) AS authorized`,
        [ids.tenant, first.intentId, first.attemptId, phone, destinationHash, contentHash],
      );
      expect(authorized.rows[0]?.authorized).toBe(true);

      await revokeClient.query('BEGIN');
      const revokePid = (await revokeClient.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]!.pid;
      const revokeInsert = revokeClient.query(`INSERT INTO "ConsentEvent"(id,"tenantId","patientId",purpose,granted,source,"occurredAt")
        VALUES(gen_random_uuid(),$1,$2,'MARKETING',false,'patient_request',clock_timestamp())`, [ids.tenant, ids.patient]);
      await waitForDatabaseBlock(revokePid, workerPid);

      expect((await workerClient.query<{ state: string }>(`SELECT app_complete_review_request_attempt(
        $1,$2,$3,'submitted','SMMARKETINGFENCE1234',NULL) AS state`,
      [ids.tenant, first.intentId, first.attemptId])).rows[0]?.state).toBe('submitted');
      await workerClient.query('COMMIT');
      workerCommitted = true;
      await revokeInsert;
      await revokeClient.query('COMMIT');
      revokeCommitted = true;

      const rejected = await context(workerPool!, 'worker', client => client.query<{ authorized: boolean }>(
        `SELECT app_authorize_review_request_provider_io($1,$2,$3,$4,$5,$6) AS authorized`,
        [ids.tenant, later.intentId, later.attemptId, phone, destinationHash, contentHash],
      ));
      expect(rejected.rows[0]?.authorized).toBe(false);
      const truth = await owner!.query(`SELECT i.state AS "firstState",
        EXISTS(SELECT 1 FROM "ConsentEvent" c WHERE c."tenantId"=$1 AND c."patientId"=$2
          AND c.purpose='MARKETING' AND c.granted=false) AS revoked
        FROM "ReviewRequestDeliveryIntent" i WHERE i.id=$3`, [ids.tenant, ids.patient, first.intentId]);
      expect(truth.rows[0]).toMatchObject({ firstState: 'SUBMITTED', revoked: true });
    } finally {
      if (!workerCommitted) await workerClient.query('ROLLBACK').catch(() => undefined);
      if (!revokeCommitted) await revokeClient.query('ROLLBACK').catch(() => undefined);
      workerClient.release();
      revokeClient.release();
    }
  });
});
