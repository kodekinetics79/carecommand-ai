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
});
