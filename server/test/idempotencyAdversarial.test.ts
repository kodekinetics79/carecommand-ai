import 'dotenv/config';
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { appendFileSync } from 'node:fs';

const OBS = process.env.ADV_OBS_FILE ?? '/tmp/adv-observations.log';
function note(...parts: unknown[]) {
  const line = parts.map(p => (typeof p === 'string' ? p : JSON.stringify(p))).join(' ');
  appendFileSync(OBS, `${line}\n`);
  console.log(line);
}

vi.mock('../workers/queues', () => ({
  redisConnection: {},
  autopilotQueue: { client: Promise.resolve(undefined), add: async () => undefined },
  enqueueAutopilotExecution: async () => undefined,
  complianceQueue: { add: async () => undefined },
  registerComplianceSchedules: async () => undefined,
  campaignQueue: { add: async () => undefined },
  registerCampaignSchedules: async () => undefined,
}));

const { buildApp } = await import('../app');
const { fixtureDb: db } = await import('./helpers/fixtureDb');
const { signPlatformToken } = await import('../lib/platformAuth');
const { generatePasswordHash } = await import('../lib/security');

let app: FastifyInstance;
const cleanup: Array<() => Promise<void>> = [];

beforeAll(async () => { app = await buildApp(); }, 60_000);
afterAll(async () => {
  for (const fn of cleanup.reverse()) await fn().catch(() => {});
  await app?.close();
  await db.$disconnect();
});

async function provision(tag: string) {
  const tenantId = randomUUID();
  const platformUserId = randomUUID();
  await db.platformUser.create({
    data: {
      id: platformUserId,
      email: `${tag}-${platformUserId.slice(0, 8)}@carecommand.test`,
      name: `Adversarial ${tag}`,
      passwordHash: await generatePasswordHash('adversarial-password-2026!'),
      role: 'PLATFORM_ADMIN',
      status: 'active',
    },
  });
  await db.tenant.create({ data: { id: tenantId, name: `Adv ${tag}`, slug: `adv-${tag}-${tenantId.slice(0, 8)}` } });
  await db.branch.create({ data: { tenantId, name: 'Main', location: 'Main' } });
  cleanup.push(async () => { await db.platformAuditEvent.deleteMany({ where: { tenantId } }); });
  cleanup.push(async () => { await db.idempotencyKey.deleteMany({ where: { tenantId } }); });
  cleanup.push(async () => { await db.tenant.delete({ where: { id: tenantId } }); });
  cleanup.push(async () => { await db.platformUser.delete({ where: { id: platformUserId } }); });
  const headers = {
    authorization: `Bearer ${signPlatformToken(app, { id: platformUserId, role: 'PLATFORM_ADMIN' })}`,
    'content-type': 'application/json',
  };
  return { tenantId, platformUserId, headers };
}

// Patients CSV with NO external_ref: every valid row is an unconditional
// tx.patient.create, so a second execution of the same import shows up as a
// duplicate row instead of being masked by the tenantId_externalRef upsert.
const anonCsv = ['first_name,last_name,branch_name', 'Race,Condition,Main'].join('\n');

function commit(tenantId: string, headers: Record<string, string>, key: string, csvText = anonCsv) {
  return app.inject({
    method: 'POST',
    url: `/v1/platform/tenants/${tenantId}/pilot-import/patients/commit`,
    headers: { ...headers, 'idempotency-key': key },
    payload: JSON.stringify({ csvText, mapping: {} }),
  });
}

describe('idempotency under concurrency and failure', () => {
  it('T1: two identical commits fired concurrently under one key import at most once', async () => {
    const { tenantId, headers } = await provision('t1');
    const key = `t1-${tenantId}`;
    const [a, b] = await Promise.all([commit(tenantId, headers, key), commit(tenantId, headers, key)]);
    note('T1 status codes:', [a.statusCode, b.statusCode], 'bodies:', [a.body.slice(0, 160), b.body.slice(0, 160)]);
    const patients = await db.patient.count({ where: { tenantId } });
    const tenantAudits = await db.auditEvent.count({ where: { tenantId, action: 'pilot.import.committed' } });
    const intents = await db.platformAuditEvent.count({ where: { tenantId, action: 'pilot.import.committed.requested' } });
    note('T1 patients:', patients, 'tenantAudits:', tenantAudits, 'intents:', intents);
    expect(patients).toBe(1);
    expect(tenantAudits).toBe(1);
    expect(intents).toBe(1);
  }, 60_000);

  it('T2: five identical commits fired concurrently under one key import at most once', async () => {
    const { tenantId, headers } = await provision('t2');
    const key = `t2-${tenantId}`;
    const results = await Promise.all(Array.from({ length: 5 }, () => commit(tenantId, headers, key)));
    const codes = results.map(r => r.statusCode);
    const patients = await db.patient.count({ where: { tenantId } });
    const tenantAudits = await db.auditEvent.count({ where: { tenantId, action: 'pilot.import.committed' } });
    const intents = await db.platformAuditEvent.count({ where: { tenantId, action: 'pilot.import.committed.requested' } });
    note('T2 codes:', codes, 'patients:', patients, 'tenantAudits:', tenantAudits, 'intents:', intents);
    expect(patients).toBe(1);
    expect(tenantAudits).toBe(1);
    expect(intents).toBe(1);
  }, 60_000);

  it('T3: two identical preset saves fired concurrently under one key create one preset', async () => {
    const { tenantId, headers } = await provision('t3');
    const key = `t3-${tenantId}`;
    const payload = JSON.stringify({ entityType: 'patients', name: 'Race preset', mapping: { firstName: 'first_name' }, isDefault: true });
    const post = () => app.inject({
      method: 'POST',
      url: `/v1/platform/tenants/${tenantId}/pilot-import/presets`,
      headers: { ...headers, 'idempotency-key': key },
      payload,
    });
    const [a, b] = await Promise.all([post(), post()]);
    const presets = await db.pilotImportPreset.count({ where: { tenantId } });
    const saved = await db.platformAuditEvent.count({ where: { tenantId, action: 'pilot.import.preset.saved' } });
    note('T3 codes:', [a.statusCode, b.statusCode], 'presets:', presets, 'saved events:', saved);
    expect(presets).toBe(1);
    // A replay returns from withIdempotentOperation without invoking the route
    // body at all, so it cannot emit this event. More than one event therefore
    // means the operation body executed more than once under a single key.
    expect(saved).toBe(1);
  }, 60_000);

  it('T4: a failure deep inside the work does not poison the key', async () => {
    const { tenantId, headers } = await provision('t4');
    const suffix = randomUUID().replaceAll('-', '');
    const fn = `adv_patient_fail_${suffix}`;
    const trg = `adv_patient_fail_trg_${suffix}`;
    await db.$executeRawUnsafe(`
      CREATE FUNCTION public."${fn}"() RETURNS trigger LANGUAGE plpgsql AS $fn$
      BEGIN
        IF NEW."tenantId" = '${tenantId}'::uuid THEN RAISE EXCEPTION 'injected patient insert failure'; END IF;
        RETURN NEW;
      END $fn$`);
    await db.$executeRawUnsafe(`CREATE TRIGGER "${trg}" BEFORE INSERT ON public."Patient" FOR EACH ROW EXECUTE FUNCTION public."${fn}"()`);
    const drop = async () => {
      await db.$executeRawUnsafe(`DROP TRIGGER IF EXISTS "${trg}" ON public."Patient"`);
      await db.$executeRawUnsafe(`DROP FUNCTION IF EXISTS public."${fn}"()`);
    };
    cleanup.push(drop);

    const key = `t4-${tenantId}`;
    const failed = await commit(tenantId, headers, key);
    const claimAfterFailure = await db.idempotencyKey.findFirst({ where: { tenantId, scope: { contains: 'import.commit.patients' } } });
    note('T4 first status:', failed.statusCode, 'claim after failure:', JSON.stringify({
      inFlightUntil: claimAfterFailure?.inFlightUntil,
      responseStatus: claimAfterFailure?.responseStatus,
      intentRecordedAt: claimAfterFailure?.intentRecordedAt,
      expiresAt: claimAfterFailure?.expiresAt,
    }));
    expect(failed.statusCode).toBe(500);

    await drop();
    const retry = await commit(tenantId, headers, key);
    const patients = await db.patient.count({ where: { tenantId } });
    const intents = await db.platformAuditEvent.count({ where: { tenantId, action: 'pilot.import.committed.requested' } });
    note('T4 retry status:', retry.statusCode, 'patients:', patients, 'intents:', intents);
    expect(retry.statusCode).toBe(200);
    expect(patients).toBe(1);
    expect(intents).toBe(1);
  }, 60_000);

  it('T5: an in-flight import whose lease has elapsed is executed a SECOND time under the same key', async () => {
    const { tenantId, headers } = await provision('t5');
    const suffix = randomUUID().replaceAll('-', '');
    const fn = `adv_patient_slow_${suffix}`;
    const trg = `adv_patient_slow_trg_${suffix}`;
    // Makes the commit transaction long-running, the way a real multi-thousand-row
    // CSV does. The route gives the work a 120s budget; the lease is 60s.
    await db.$executeRawUnsafe(`
      CREATE FUNCTION public."${fn}"() RETURNS trigger LANGUAGE plpgsql AS $fn$
      BEGIN
        IF NEW."tenantId" = '${tenantId}'::uuid THEN PERFORM pg_sleep(4); END IF;
        RETURN NEW;
      END $fn$`);
    await db.$executeRawUnsafe(`CREATE TRIGGER "${trg}" BEFORE INSERT ON public."Patient" FOR EACH ROW EXECUTE FUNCTION public."${fn}"()`);
    cleanup.push(async () => {
      await db.$executeRawUnsafe(`DROP TRIGGER IF EXISTS "${trg}" ON public."Patient"`);
      await db.$executeRawUnsafe(`DROP FUNCTION IF EXISTS public."${fn}"()`);
    });

    const key = `t5-${tenantId}`;
    const first = commit(tenantId, headers, key);

    // Wait for the claim, then rewind inFlightUntil into the past. This is
    // exactly the state the row reaches by itself once LEASE_MS (60s) elapses
    // while an import inside its 120s budget is still running.
    let claim: { id: string } | null = null;
    for (let i = 0; i < 200 && !claim; i++) {
      claim = await db.idempotencyKey.findFirst({ where: { tenantId, scope: { contains: 'import.commit.patients' } }, select: { id: true } });
      if (!claim) await new Promise(resolve => setTimeout(resolve, 20));
    }
    expect(claim).not.toBeNull();
    await db.idempotencyKey.update({ where: { id: claim!.id }, data: { inFlightUntil: new Date(Date.now() - 1000) } });

    const second = await commit(tenantId, headers, key);
    const firstRes = await first;
    const patients = await db.patient.count({ where: { tenantId } });
    const tenantAudits = await db.auditEvent.count({ where: { tenantId, action: 'pilot.import.committed' } });
    const intents = await db.platformAuditEvent.count({ where: { tenantId, action: 'pilot.import.committed.requested' } });
    note('T5 first:', firstRes.statusCode, 'second:', second.statusCode,
      'patients:', patients, 'tenantAudits:', tenantAudits, 'intents:', intents);
    note('T5 second body:', second.body.slice(0, 220));
    // The helper's own contract: "repeating the exact same request under K does
    // the work AT MOST ONCE".
    expect(patients).toBe(1);
    expect(tenantAudits).toBe(1);
  }, 120_000);

  it('T6: a post-commit outcome-event failure returns 500 for work that DID commit', async () => {
    const { tenantId, headers } = await provision('t6');
    const suffix = randomUUID().replaceAll('-', '');
    const fn = `adv_platform_audit_fail_${suffix}`;
    const trg = `adv_platform_audit_fail_trg_${suffix}`;
    await db.$executeRawUnsafe(`
      CREATE FUNCTION public."${fn}"() RETURNS trigger LANGUAGE plpgsql AS $fn$
      BEGIN
        IF NEW."tenantId" = '${tenantId}'::uuid AND NEW.action = 'pilot.import.preset.saved'
          THEN RAISE EXCEPTION 'injected preset outcome audit failure'; END IF;
        RETURN NEW;
      END $fn$`);
    await db.$executeRawUnsafe(`CREATE TRIGGER "${trg}" BEFORE INSERT ON public."PlatformAuditEvent" FOR EACH ROW EXECUTE FUNCTION public."${fn}"()`);
    const drop = async () => {
      await db.$executeRawUnsafe(`DROP TRIGGER IF EXISTS "${trg}" ON public."PlatformAuditEvent"`);
      await db.$executeRawUnsafe(`DROP FUNCTION IF EXISTS public."${fn}"()`);
    };
    cleanup.push(drop);

    const key = `t6-${tenantId}`;
    const payload = JSON.stringify({ entityType: 'patients', name: 'Outcome preset', mapping: { firstName: 'first_name' }, isDefault: true });
    const post = () => app.inject({
      method: 'POST',
      url: `/v1/platform/tenants/${tenantId}/pilot-import/presets`,
      headers: { ...headers, 'idempotency-key': key },
      payload,
    });
    const first = await post();
    const presetsAfterFirst = await db.pilotImportPreset.count({ where: { tenantId } });
    const claim = await db.idempotencyKey.findFirst({ where: { tenantId, scope: { contains: 'import.preset.save' } } });
    note('T6 first status:', first.statusCode, 'presets:', presetsAfterFirst,
      'stored responseStatus:', claim?.responseStatus, 'stored body:', claim?.responseBody?.slice(0, 140));

    await drop();
    const replay = await post();
    const savedEvents = await db.platformAuditEvent.count({ where: { tenantId, action: 'pilot.import.preset.saved' } });
    const presetsAfterReplay = await db.pilotImportPreset.count({ where: { tenantId } });
    note('T6 replay status:', replay.statusCode, 'presets:', presetsAfterReplay, 'preset.saved events:', savedEvents);
    // A preset row exists and a receipt is stored for it, so an outcome record
    // must exist too.
    expect(savedEvents).toBeGreaterThan(0);
  }, 60_000);

  it('T7: a held lease rejects with in_flight but the key is recoverable once it lapses', async () => {
    const { tenantId, headers } = await provision('t7');
    const key = `t7-${tenantId}`;
    // A process that crashed mid-attempt: claim row present, lease held, no
    // stored response. This is what a SIGKILL during the import leaves behind.
    const scope = `pilot:import.commit.patients:${tenantId}`;
    const row = await db.idempotencyKey.create({
      data: { tenantId, scope, key, inFlightUntil: new Date(Date.now() + 60_000), expiresAt: new Date(Date.now() + 7 * 86_400_000) },
    });
    const blocked = await commit(tenantId, headers, key);
    note('T7 while lease held:', blocked.statusCode, blocked.body.slice(0, 180));
    expect(blocked.statusCode).toBe(409);

    await db.idempotencyKey.update({ where: { id: row.id }, data: { inFlightUntil: new Date(Date.now() - 1000) } });
    const recovered = await commit(tenantId, headers, key);
    const patients = await db.patient.count({ where: { tenantId } });
    note('T7 after lease lapse:', recovered.statusCode, 'patients:', patients, 'body:', recovered.body.slice(0, 180));
    expect(recovered.statusCode).toBe(200);
    expect(patients).toBe(1);
  }, 60_000);

  it('T8: the retention sweeper deletes expired claims and leaves legacy NULL-expiry claims alone', async () => {
    const { tenantId } = await provision('t8');
    const { runTenantComplianceJob } = await import('../workers/compliance.worker');
    const expired = await db.idempotencyKey.create({
      data: {
        tenantId, scope: `pilot:import.commit.patients:${tenantId}`, key: `t8-expired-${tenantId}`,
        responseStatus: 200, responseBody: '{"secret":"receipt"}',
        completedAt: new Date(Date.now() - 8 * 86_400_000), expiresAt: new Date(Date.now() - 86_400_000),
      },
    });
    const legacy = await db.idempotencyKey.create({
      data: { tenantId, scope: `receptionist.legacy:${tenantId}`, key: `t8-legacy-${tenantId}`, resultId: randomUUID() },
    });
    const live = await db.idempotencyKey.create({
      data: {
        tenantId, scope: `pilot:import.commit.appointments:${tenantId}`, key: `t8-live-${tenantId}`,
        responseStatus: 200, responseBody: '{"ok":true}', expiresAt: new Date(Date.now() + 86_400_000),
      },
    });
    let sweepError: string | null = null;
    await runTenantComplianceJob('idempotency-retention-sweep', tenantId).catch((error: unknown) => {
      sweepError = error instanceof Error ? error.message : String(error);
    });
    const after = await db.idempotencyKey.findMany({ where: { tenantId }, select: { id: true } });
    const ids = after.map(row => row.id);
    note('T8 sweepError:', sweepError, 'expiredStillPresent:', ids.includes(expired.id),
      'legacyKept:', ids.includes(legacy.id), 'liveKept:', ids.includes(live.id));
    expect(sweepError).toBeNull();
    expect(ids.includes(expired.id)).toBe(false);
    expect(ids.includes(legacy.id)).toBe(true);
    expect(ids.includes(live.id)).toBe(true);
  }, 60_000);

  // Root cause of T2/T3. acquireClaim() decides "is this already answered?" from
  // the in-memory snapshot it read (row.responseStatus !== null), then acquires
  // the lease with a SEPARATE statement whose predicate is
  //   inFlightUntil IS NULL OR inFlightUntil < now
  // storeOnCommit() sets inFlightUntil back to NULL when it stores the response,
  // so a COMPLETED claim satisfies that predicate exactly as a never-attempted
  // one does. Any reader whose snapshot was taken before the winner finished is
  // handed the claim and runs the work a second time.
  it('T9: the lease predicate grants a claim on an ALREADY-COMPLETED row', async () => {
    const { tenantId } = await provision('t9');
    const completed = await db.idempotencyKey.create({
      data: {
        tenantId,
        scope: `pilot:import.commit.patients:${tenantId}`,
        key: `t9-${tenantId}`,
        requestFingerprint: 'deadbeef',
        responseStatus: 200,
        responseBody: '{"summary":{"created":1}}',
        completedAt: new Date(),
        inFlightUntil: null, // exactly what storeOnCommit leaves behind
        expiresAt: new Date(Date.now() + 7 * 86_400_000),
      },
    });
    const now = new Date();
    const taken = await db.idempotencyKey.updateMany({
      where: { id: completed.id, OR: [{ inFlightUntil: null }, { inFlightUntil: { lt: now } }] },
      data: { inFlightUntil: new Date(now.getTime() + 60_000) },
    });
    note('T9 lease grants over a completed, already-answered claim, updateMany count:', taken.count);
    // A completed claim must never be re-leasable. The predicate needs
    // responseStatus: null in its WHERE clause to make the check atomic.
    expect(taken.count).toBe(0);
  }, 60_000);

  it('T10: eight concurrent identical commits under one key (repeatability of T2)', async () => {
    for (let round = 0; round < 3; round++) {
      const { tenantId, headers } = await provision(`t10r${round}`);
      const key = `t10-${round}-${tenantId}`;
      const results = await Promise.all(Array.from({ length: 8 }, () => commit(tenantId, headers, key)));
      const patients = await db.patient.count({ where: { tenantId } });
      const tenantAudits = await db.auditEvent.count({ where: { tenantId, action: 'pilot.import.committed' } });
      note(`T10 round ${round} codes:`, results.map(r => r.statusCode), 'patients:', patients, 'tenantAudits:', tenantAudits);
      expect(patients).toBe(1);
      expect(tenantAudits).toBe(1);
    }
  }, 180_000);
});
