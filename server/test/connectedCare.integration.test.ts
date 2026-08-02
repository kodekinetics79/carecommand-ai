import 'dotenv/config';
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { randomUUID, createHmac } from 'node:crypto';
import type { FastifyInstance } from 'fastify';

// Stub the BullMQ queues module so no Redis connection opens (rate-limiter
// falls back to its in-memory store) and the test process exits cleanly.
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
const { recomputeEntitlements } = await import('../lib/entitlements');
const { encryptSecret } = await import('../lib/security');
const { legacyReadingDedupeKey } = await import('../lib/connectedCare/deviceAdapters');
const { detectOfflineDevices } = await import('../lib/connectedCare/safetyDetection');
const { buildRpmEvidenceSnapshot, lockRpmEvidence, rpmPeriodBounds } = await import('../lib/connectedCare/rpmEvidence');
const { RPM_CONSENT_TEMPLATE } = await import('../lib/connectedCare/rpmConsent');
const { lockActivePatient } = await import('../lib/patientLifecycle');
const { computeAndStoreRpmReadiness, countProviderReviewedRpmEvidencePatients } = await import('../lib/connectedCare/rpmReadinessService');
const { aiContextBuilder } = await import('../lib/ai/context');
const { runWithTenantContext } = await import('../lib/tenantContext');
const { PLANS } = await import('../modules/subscriptions/catalog');

// Configure a per-tenant device provider row with an encrypted webhook secret,
// exactly as the devices config route / seed do. This is what makes an inbound
// webhook verifiable (and therefore ingestible) for that tenant.
async function configureDeviceProviderSecret(tenantId: string, providerKey: string, webhookSecret: string) {
  await db.deviceProvider.upsert({
    where: { tenantId_providerKey: { tenantId, providerKey } },
    create: { tenantId, providerKey, displayName: providerKey, category: 'DIRECT_API', mode: 'sandbox', status: 'SANDBOX', encryptedConfig: encryptSecret(JSON.stringify({ webhookSecret })), webhookConfigured: true },
    update: { encryptedConfig: encryptSecret(JSON.stringify({ webhookSecret })), webhookConfigured: true },
  });
}
// Sign exactly what the webhook route verifies: JSON.stringify(request.body).
function signWebhook(secret: string, payload: unknown): { raw: string; sig: string } {
  const raw = JSON.stringify(payload);
  return { raw, sig: createHmac('sha256', secret).update(raw).digest('hex') };
}

let app: FastifyInstance;
const createdTenantIds: string[] = [];
const RPM_TEST_REFERENCE_TIME = new Date('2026-07-20T12:00:00.000Z');

async function makeTenant(planKey: 'enterprise' | 'starter') {
  const id = randomUUID();
  await db.tenant.create({ data: { id, name: `it-${id.slice(0, 6)}`, slug: `it-${id.slice(0, 8)}` } });
  createdTenantIds.push(id);
  const plan = await db.subscriptionPlan.findUnique({ where: { key: planKey } });
  await db.tenantSubscription.create({ data: { tenantId: id, planId: plan!.id, status: 'ACTIVE', startedAt: new Date() } });
  await recomputeEntitlements(id, db);
  const branch = await db.branch.create({ data: { tenantId: id, name: 'b', location: 'x' } });
  const patient = await db.patient.create({ data: { tenantId: id, branchId: branch.id, firstName: 'IT', lastName: 'Patient', lifecycleStage: 'NEW' } });
  const payer = await db.insurancePayer.create({ data: { tenantId: id, name: 'Aetna', sourceProvider: 'stedi' } });
  const activePolicy = await db.patientInsurancePolicy.create({ data: { tenantId: id, branchId: branch.id, patientId: patient.id, payerId: payer.id, planName: 'PPO', memberId: 'AET-110293', coverageOrder: 1 } });
  const inactivePolicy = await db.patientInsurancePolicy.create({ data: { tenantId: id, branchId: branch.id, patientId: patient.id, payerId: payer.id, planName: 'Secondary', memberId: 'AET-1100', coverageOrder: 2 } });
  // Real users — the auth plugin derives the role from the DB user, not the token.
  const adminUser = await db.user.create({ data: { tenantId: id, role: 'ADMIN', active: true, email: `a-${id.slice(0, 8)}@it.test`, displayName: 'Admin' } });
  const providerUser = await db.user.create({ data: { tenantId: id, branchId: branch.id, role: 'PROVIDER', active: true, email: `p-${id.slice(0, 8)}@it.test`, displayName: 'Provider' } });
  const providerProfile = await db.providerProfile.create({ data: { tenantId: id, branchId: branch.id, userId: providerUser.id, specialty: 'Primary Care' } });
  return { id, branchId: branch.id, patientId: patient.id, activePolicyId: activePolicy.id, inactivePolicyId: inactivePolicy.id, adminUserId: adminUser.id, providerUserId: providerUser.id, providerProfileId: providerProfile.id };
}
const tok = (tenantId: string, userId: string) => app.jwt.sign({ userId, tenantId, role: 'OWNER', type: 'access' });
const auth = (t: string, ip = '203.0.113.1') => ({ authorization: `Bearer ${t}`, 'x-forwarded-for': ip });

type TenantFixture = Awaited<ReturnType<typeof makeTenant>>;

function inTenant<T>(t: TenantFixture, work: () => Promise<T>): Promise<T> {
  return runWithTenantContext(t.id, async () => work(), { id: t.adminUserId, role: 'ADMIN' });
}

function rpmConsentPayload(patientId: string, granted: boolean, method?: 'verbal' | 'written' | 'portal' | 'esign') {
  return {
    patientId, consentType: 'rpm', granted, ...(method ? { method } : {}),
    templateId: RPM_CONSENT_TEMPLATE.id,
    templateVersion: RPM_CONSENT_TEMPLATE.version,
    attestationAccepted: true,
  };
}

async function prepareRpmBaseEvidence(t: TenantFixture, deviceId?: string) {
  const admin = auth(tok(t.id, t.adminUserId));
  expect((await app.inject({ method: 'POST', url: '/v1/connected-care/enrollments', headers: admin, payload: { patientId: t.patientId, providerKey: 'withings', ...(deviceId ? { deviceId } : {}) } })).statusCode).toBe(201);
  await db.patientDeviceEnrollment.update({
    where: { tenantId_patientId_providerKey: { tenantId: t.id, patientId: t.patientId, providerKey: 'withings' } },
    data: { enrolledAt: rpmPeriodBounds(new Date()).start },
  });
  expect((await app.inject({ method: 'POST', url: '/v1/connected-care/consent', headers: admin, payload: rpmConsentPayload(t.patientId, true, 'written') })).statusCode).toBe(201);

  const now = new Date();
  await db.deviceReading.createMany({
    data: Array.from({ length: 16 }, (_, day) => ({
      tenantId: t.id,
      patientId: t.patientId,
      branchId: t.branchId,
      readingType: 'weight',
      value: `${80 + day / 10}`,
      numericValue: 80 + day / 10,
      unit: 'kg',
      capturedAt: new Date(now.getTime() - day * 24 * 60 * 60_000),
      source: 'webhook',
      validationStatus: 'valid',
      dedupeKey: `rpm-fixture-${t.id}-${day}`,
    })),
  });
  return { admin, now };
}

async function prepareCompleteRpmEvidence(t: TenantFixture, deviceId?: string) {
  const { admin, now } = await prepareRpmBaseEvidence(t, deviceId);
  const endedAt = new Date(now.getTime() - 2 * 60_000);
  const startedAt = new Date(endedAt.getTime() - 20 * 60_000);
  const review = await app.inject({
    method: 'PATCH',
    url: `/v1/connected-care/rpm-readiness/${t.patientId}/review`,
    headers: admin,
    payload: {
      reviewEventId: randomUUID(),
      sourceRef: `ehr-${randomUUID()}`,
      provenance: 'EHR_TIMER',
      startedAt,
      endedAt,
      communicationFlag: true,
    },
  });
  expect(review.statusCode).toBe(200);
  expect(review.json().status).toBe('NEEDS_REVIEW');
  return { admin, now, firstReviewStartedAt: startedAt };
}

async function signoffRpm(patientId: string, headers: Record<string, string>) {
  const readiness = (await app.inject({ method: 'GET', url: '/v1/connected-care/rpm-readiness', headers })).json() as Array<{ patientId: string; evidenceVersion: string; evidenceHash: string }>;
  const evidence = readiness.find(row => row.patientId === patientId);
  if (!evidence) throw new Error('RPM readiness fixture is missing');
  return app.inject({
    method: 'POST', url: `/v1/connected-care/rpm-readiness/${patientId}/signoff`, headers,
    payload: { expectedEvidenceVersion: evidence.evidenceVersion, expectedEvidenceHash: evidence.evidenceHash },
  });
}

async function racePatientArchive(
  t: TenantFixture,
  trigger: () => Promise<{ statusCode: number; json(): Record<string, unknown> }>,
) {
  let releaseArchive!: () => void;
  let archiveLocked!: () => void;
  const release = new Promise<void>(resolve => { releaseArchive = resolve; });
  const locked = new Promise<void>(resolve => { archiveLocked = resolve; });
  const archive = inTenant(t, () => db.$transaction(async tx => {
    const patient = await lockActivePatient(tx, { tenantId: t.id, patientId: t.patientId, branchId: t.branchId });
    if (!patient) throw new Error('archive race fixture patient is inactive');
    archiveLocked();
    await release;
    await tx.patient.update({ where: { id: t.patientId }, data: { deletedAt: new Date() } });
  }));
  await locked;
  const response = trigger();
  await new Promise(resolve => setTimeout(resolve, 40));
  releaseArchive();
  await archive;
  return response;
}

async function racePatientHandoff(
  t: TenantFixture,
  destinationBranchId: string,
  trigger: () => Promise<{ statusCode: number; json(): Record<string, unknown> }>,
) {
  let releaseHandoff!: () => void;
  let handoffLocked!: () => void;
  const release = new Promise<void>(resolve => { releaseHandoff = resolve; });
  const locked = new Promise<void>(resolve => { handoffLocked = resolve; });
  const handoff = inTenant(t, () => db.$transaction(async tx => {
    const patient = await lockActivePatient(tx, { tenantId: t.id, patientId: t.patientId, branchId: t.branchId });
    if (!patient) throw new Error('handoff race fixture patient is inactive');
    handoffLocked();
    await release;
    await tx.patient.update({ where: { id: t.patientId }, data: { branchId: destinationBranchId } });
  }));
  await locked;
  const response = trigger();
  await new Promise(resolve => setTimeout(resolve, 40));
  releaseHandoff();
  await handoff;
  return response;
}

beforeAll(async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(RPM_TEST_REFERENCE_TIME);
  app = await buildApp();
  for (const definition of PLANS.filter(plan => plan.key === 'enterprise' || plan.key === 'starter')) {
    const plan = await db.subscriptionPlan.upsert({
      where: { key: definition.key }, update: {},
      create: { key: definition.key, name: definition.name, description: definition.description, tier: definition.tier },
    });
    for (const feature of definition.features) {
      await db.subscriptionPlanFeature.upsert({
        where: { planId_featureKey: { planId: plan.id, featureKey: feature.featureKey } },
        update: { included: true, limitValue: feature.limitValue, note: feature.note },
        create: { planId: plan.id, featureKey: feature.featureKey, included: true, limitValue: feature.limitValue, note: feature.note },
      });
    }
  }
}, 60_000);

afterAll(async () => {
  for (const id of createdTenantIds) await db.tenant.delete({ where: { id } }).catch(() => {});
  await app?.close();
  await db.$disconnect();
  vi.useRealTimers();
});

describe('insurance provider registry + eligibility (integration)', () => {
  it('configures Stedi sandbox, runs a health check, and never returns config', async () => {
    const t = await makeTenant('enterprise');
    const admin = tok(t.id, t.adminUserId);

    const cfg = await app.inject({ method: 'POST', url: '/v1/insurance/providers/stedi/configure', headers: auth(admin), payload: { mode: 'sandbox', config: {} } });
    expect(cfg.statusCode).toBe(200);
    const cfgBody = JSON.parse(cfg.body);
    expect(cfgBody.status).toBe('SANDBOX');
    expect(cfgBody).not.toHaveProperty('encryptedConfig');

    const health = await app.inject({ method: 'POST', url: '/v1/insurance/providers/stedi/health-check', headers: auth(admin) });
    expect(health.statusCode).toBe(200);
    expect(JSON.parse(health.body).lastHealthStatus).toBe('healthy');

    // Optum stays NOT_CONFIGURED (no fake active integration).
    const list = JSON.parse((await app.inject({ method: 'GET', url: '/v1/insurance/providers', headers: auth(admin) })).body);
    expect(list.find((p: { key: string }) => p.key === 'optum').status).toBe('NOT_CONFIGURED');
  });

  it('runs ACTIVE + INACTIVE eligibility checks and masks the member id', async () => {
    const t = await makeTenant('enterprise');
    const admin = tok(t.id, t.adminUserId);
    await app.inject({ method: 'POST', url: '/v1/insurance/providers/stedi/configure', headers: auth(admin), payload: { mode: 'sandbox', config: {} } });

    const active = JSON.parse((await app.inject({ method: 'POST', url: '/v1/insurance/eligibility/check', headers: auth(admin), payload: { patientId: t.patientId, policyId: t.activePolicyId, payerName: 'Aetna', memberId: 'AET-110293', serviceTypeCode: '30' } })).body);
    expect(active.status).toBe('ACTIVE');
    expect(active.maskedMemberId).toBe('••••0293');

    const inactive = JSON.parse((await app.inject({ method: 'POST', url: '/v1/insurance/eligibility/check', headers: auth(admin), payload: { patientId: t.patientId, policyId: t.inactivePolicyId, payerName: 'Aetna', memberId: 'AET-1100', serviceTypeCode: '30' } })).body);
    expect(inactive.status).toBe('INACTIVE');

    const history = JSON.parse((await app.inject({ method: 'GET', url: '/v1/insurance/eligibility/history', headers: auth(admin) })).body);
    expect(history.length).toBe(2);
  });

  it('enforces RBAC — a PROVIDER cannot configure providers', async () => {
    const t = await makeTenant('enterprise');
    const res = await app.inject({ method: 'POST', url: '/v1/insurance/providers/stedi/configure', headers: auth(tok(t.id, t.providerUserId)), payload: { mode: 'sandbox', config: {} } });
    expect(res.statusCode).toBe(403);
  });

  it('enforces feature gating — a starter plan has no eligibility surface', async () => {
    const t = await makeTenant('starter');
    const res = await app.inject({ method: 'GET', url: '/v1/insurance/providers', headers: auth(tok(t.id, t.adminUserId)) });
    expect(res.statusCode).toBe(403);
  });

  it('enforces tenant isolation — one tenant cannot see another tenant’s history', async () => {
    const a = await makeTenant('enterprise');
    const b = await makeTenant('enterprise');
    const aAdmin = tok(a.id, a.adminUserId);
    await app.inject({ method: 'POST', url: '/v1/insurance/providers/stedi/configure', headers: auth(aAdmin), payload: { mode: 'sandbox', config: {} } });
    await app.inject({ method: 'POST', url: '/v1/insurance/eligibility/check', headers: auth(aAdmin), payload: { patientId: a.patientId, policyId: a.activePolicyId, payerName: 'Aetna', memberId: 'AET-110293', serviceTypeCode: '30' } });

    const aHistory = JSON.parse((await app.inject({ method: 'GET', url: '/v1/insurance/eligibility/history', headers: auth(aAdmin) })).body);
    expect(aHistory.length).toBe(1);
    const bHistory = JSON.parse((await app.inject({ method: 'GET', url: '/v1/insurance/eligibility/history', headers: auth(tok(b.id, b.adminUserId)) })).body);
    expect(bHistory.length).toBe(0);
  });
});

describe('connected care — enrollment, webhook ingest, RPM readiness (integration)', () => {
  it('enrolls a patient, ingests a correctly-signed webhook reading, and creates a backend-decided alert', async () => {
    const t = await makeTenant('enterprise');
    const admin = tok(t.id, t.adminUserId);
    const SECRET = `whsec-${randomUUID()}`;
    await configureDeviceProviderSecret(t.id, 'withings', SECRET);

    const enroll = await app.inject({ method: 'POST', url: '/v1/connected-care/enrollments', headers: auth(admin), payload: { patientId: t.patientId, providerKey: 'withings', externalRef: 'EXT-IT-1' } });
    expect(enroll.statusCode).toBe(201);

    const { raw, sig } = signWebhook(SECRET, { readings: [{ patientExternalRef: 'EXT-IT-1', readingType: 'glucose', value: '330', numericValue: 330, unit: 'mg/dL', capturedAt: '2026-07-20T10:00:00.000Z' }] });
    const hook = await app.inject({ method: 'POST', url: `/v1/connected-care/${t.id}/providers/withings/webhook`, headers: { 'content-type': 'application/json', 'x-cc-signature': sig }, payload: raw });
    expect(hook.statusCode).toBe(200);
    const hb = JSON.parse(hook.body);
    expect(hb.ingested).toBe(1);
    expect(hb.alertsCreated).toBe(1); // 330 mg/dL → critical, decided server-side

    const logs = JSON.parse((await app.inject({ method: 'GET', url: '/v1/connected-care/sync-logs', headers: auth(admin) })).body);
    expect(logs[0].readingsIngested).toBe(1);
  });

  it('FAILS CLOSED: rejects an unsigned / unverifiable webhook (P0) and writes no readings; a correctly-signed one still ingests', async () => {
    const t = await makeTenant('enterprise');
    const admin = tok(t.id, t.adminUserId);
    await app.inject({ method: 'POST', url: '/v1/connected-care/enrollments', headers: auth(admin), payload: { patientId: t.patientId, providerKey: 'withings', externalRef: 'EXT-CLOSED-1' } });

    const attackPayload = { readings: [{ patientExternalRef: 'EXT-CLOSED-1', readingType: 'glucose', value: '330', numericValue: 330, unit: 'mg/dL', capturedAt: '2026-07-20T10:00:00.000Z' }] };

    // (a) No provider secret configured at all → unverifiable → REJECT. This is
    // the exact P0: an unauthenticated caller trusting only the URL tenantId.
    const noSecret = await app.inject({ method: 'POST', url: `/v1/connected-care/${t.id}/providers/withings/webhook`, headers: { 'content-type': 'application/json' }, payload: JSON.stringify(attackPayload) });
    expect(noSecret.statusCode).toBe(401);

    // Now configure a secret; an unsigned/wrong-signature request must still reject.
    const SECRET = `whsec-${randomUUID()}`;
    await configureDeviceProviderSecret(t.id, 'withings', SECRET);

    // (b) Secret configured but NO signature header → REJECT.
    const unsigned = await app.inject({ method: 'POST', url: `/v1/connected-care/${t.id}/providers/withings/webhook`, headers: { 'content-type': 'application/json' }, payload: JSON.stringify(attackPayload) });
    expect(unsigned.statusCode).toBe(401);

    // (c) Secret configured but WRONG signature → REJECT.
    const wrong = await app.inject({ method: 'POST', url: `/v1/connected-care/${t.id}/providers/withings/webhook`, headers: { 'content-type': 'application/json', 'x-cc-signature': 'deadbeef' }, payload: JSON.stringify(attackPayload) });
    expect(wrong.statusCode).toBe(401);

    // After every rejected attempt: NOT ONE reading or alert was written for this tenant.
    expect(await db.deviceReading.count({ where: { tenantId: t.id } })).toBe(0);
    expect(await db.readingAlert.count({ where: { tenantId: t.id } })).toBe(0);

    // (d) A correctly-signed request from the configured provider STILL ingests + alerts.
    const { raw, sig } = signWebhook(SECRET, attackPayload);
    const ok = await app.inject({ method: 'POST', url: `/v1/connected-care/${t.id}/providers/withings/webhook`, headers: { 'content-type': 'application/json', 'x-cc-signature': sig }, payload: raw });
    expect(ok.statusCode).toBe(200);
    expect(JSON.parse(ok.body).ingested).toBe(1);
    expect(await db.deviceReading.count({ where: { tenantId: t.id } })).toBe(1);
    expect(await db.readingAlert.count({ where: { tenantId: t.id } })).toBe(1);
  });

  it('DEDUP (P1 evidence integrity): an identical redelivered webhook reading collapses to one row + one alert', async () => {
    const t = await makeTenant('enterprise');
    const admin = tok(t.id, t.adminUserId);
    const SECRET = `whsec-${randomUUID()}`;
    await configureDeviceProviderSecret(t.id, 'withings', SECRET);
    await app.inject({ method: 'POST', url: '/v1/connected-care/enrollments', headers: auth(admin), payload: { patientId: t.patientId, providerKey: 'withings', externalRef: 'EXT-DEDUP-1' } });

    // Same measurement (same captured timestamp/value) delivered twice.
    const externalId = randomUUID();
    const payload = { readings: [{ externalId, patientExternalRef: 'EXT-DEDUP-1', readingType: 'glucose', value: '330', numericValue: 330, unit: 'mg/dL', capturedAt: '2026-07-20T10:00:00.000Z' }] };
    const { raw, sig } = signWebhook(SECRET, payload);
    const url = `/v1/connected-care/${t.id}/providers/withings/webhook`;

    const first = await app.inject({ method: 'POST', url, headers: { 'content-type': 'application/json', 'x-cc-signature': sig }, payload: raw });
    expect(JSON.parse(first.body).ingested).toBe(1);
    const second = await app.inject({ method: 'POST', url, headers: { 'content-type': 'application/json', 'x-cc-signature': sig }, payload: raw });
    const sb = JSON.parse(second.body);
    expect(sb.ingested).toBe(0);       // redelivery ingests nothing
    expect(sb.duplicates).toBe(1);
    expect(sb.alertsCreated).toBe(0);  // no duplicate alert

    // Exactly one reading + one alert for this tenant → device-days not inflated.
    expect(await db.deviceReading.count({ where: { tenantId: t.id } })).toBe(1);
    expect(await db.readingAlert.count({ where: { tenantId: t.id } })).toBe(1);

    const changedPayload = { readings: [{ externalId, patientExternalRef: 'EXT-DEDUP-1', readingType: 'glucose', value: '331', numericValue: 331, unit: 'mg/dL', capturedAt: '2026-07-20T10:00:00.000Z' }] };
    const changedSigned = signWebhook(SECRET, changedPayload);
    const changed = await app.inject({ method: 'POST', url, headers: { 'content-type': 'application/json', 'x-cc-signature': changedSigned.sig }, payload: changedSigned.raw });
    expect(changed.statusCode).toBe(409);
    expect(changed.json().message).toBe('Reading event identity was already used for a different payload');

    const otherPatient = await db.patient.create({ data: { tenantId: t.id, branchId: t.branchId, firstName: 'Other', lastName: 'RPM', lifecycleStage: 'NEW' } });
    await app.inject({ method: 'POST', url: '/v1/connected-care/enrollments', headers: auth(admin), payload: { patientId: otherPatient.id, providerKey: 'withings', externalRef: 'EXT-DEDUP-2' } });
    const crossPatientPayload = { readings: [{ externalId, patientExternalRef: 'EXT-DEDUP-2', readingType: 'glucose', value: '330', numericValue: 330, unit: 'mg/dL', capturedAt: '2026-07-20T10:00:00.000Z' }] };
    const crossPatientSigned = signWebhook(SECRET, crossPatientPayload);
    const crossPatient = await app.inject({ method: 'POST', url, headers: { 'content-type': 'application/json', 'x-cc-signature': crossPatientSigned.sig }, payload: crossPatientSigned.raw });
    expect(crossPatient.statusCode).toBe(409);
    expect(crossPatient.json().message).toBe('Reading event identity was already used for a different payload');
    expect(await db.deviceReading.count({ where: { tenantId: t.id } })).toBe(1);
  });

  it('replays a pre-migration keyless webhook row through its legacy identity alias after upgrade', async () => {
    const t = await makeTenant('enterprise');
    const secret = `whsec-${randomUUID()}`;
    const externalRef = `legacy-keyless-${randomUUID()}`;
    await configureDeviceProviderSecret(t.id, 'withings', secret);
    await app.inject({ method: 'POST', url: '/v1/connected-care/enrollments', headers: auth(tok(t.id, t.adminUserId)), payload: { patientId: t.patientId, providerKey: 'withings', externalRef } });

    const capturedAt = new Date('2026-07-18T10:30:00.000Z');
    const legacyKey = legacyReadingDedupeKey({
      providerKey: 'withings', patientId: t.patientId, readingType: 'glucose',
      capturedAt, value: '330', numericValue: 330, valueSecondary: null,
    });
    // This is the row shape produced by applying the identity migration to a
    // keyless reading written by the previous algorithm.
    const legacy = await db.deviceReading.create({
      data: {
        tenantId: t.id, patientId: t.patientId, branchId: t.branchId,
        readingType: 'glucose', value: '330', numericValue: 330,
        unit: 'mg/dL', capturedAt, source: 'webhook', validationStatus: 'valid',
        dedupeKey: legacyKey, ingestIdentityKey: legacyKey, payloadFingerprint: null,
      },
    });
    await db.readingAlert.create({ data: { tenantId: t.id, patientId: t.patientId, branchId: t.branchId, readingId: legacy.id, severity: 'critical', alertType: 'abnormal_reading', status: 'open', generatedReason: 'legacy fixture' } });

    const payload = { readings: [{ patientExternalRef: externalRef, readingType: 'glucose', value: '330', numericValue: 330, unit: 'mg/dL', capturedAt: capturedAt.toISOString() }] };
    const signed = signWebhook(secret, payload);
    const response = await app.inject({ method: 'POST', url: `/v1/connected-care/${t.id}/providers/withings/webhook`, headers: { 'content-type': 'application/json', 'x-cc-signature': signed.sig }, payload: signed.raw });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ ingested: 0, duplicates: 1, alertsCreated: 0, invalid: 0 });
    expect(await db.deviceReading.count({ where: { tenantId: t.id } })).toBe(1);
    expect(await db.readingAlert.count({ where: { tenantId: t.id } })).toBe(1);
  });

  it('rolls back a whole multi-reading batch on a later identity collision and records a PHI-safe terminal receipt', async () => {
    const t = await makeTenant('enterprise');
    const secret = `whsec-${randomUUID()}`;
    const externalRef = `atomic-batch-${randomUUID()}`;
    const collisionId = randomUUID();
    const newId = randomUUID();
    const url = `/v1/connected-care/${t.id}/providers/withings/webhook`;
    await configureDeviceProviderSecret(t.id, 'withings', secret);
    await app.inject({ method: 'POST', url: '/v1/connected-care/enrollments', headers: auth(tok(t.id, t.adminUserId)), payload: { patientId: t.patientId, providerKey: 'withings', externalRef } });

    const original = { readings: [{ externalId: collisionId, patientExternalRef: externalRef, readingType: 'glucose', value: '330', numericValue: 330, unit: 'mg/dL', capturedAt: '2026-07-12T10:00:00.000Z' }] };
    const originalSigned = signWebhook(secret, original);
    expect((await app.inject({ method: 'POST', url, headers: { 'content-type': 'application/json', 'x-cc-signature': originalSigned.sig }, payload: originalSigned.raw })).statusCode).toBe(200);

    const collisionBatch = { readings: [
      { externalId: newId, patientExternalRef: externalRef, readingType: 'glucose', value: '340', numericValue: 340, unit: 'mg/dL', capturedAt: '2026-07-13T10:00:00.000Z' },
      { externalId: collisionId, patientExternalRef: externalRef, readingType: 'glucose', value: '331', numericValue: 331, unit: 'mg/dL', capturedAt: '2026-07-12T10:00:00.000Z' },
    ] };
    const collisionSigned = signWebhook(secret, collisionBatch);
    const failed = await app.inject({ method: 'POST', url, headers: { 'content-type': 'application/json', 'x-cc-signature': collisionSigned.sig }, payload: collisionSigned.raw });
    expect(failed.statusCode).toBe(409);
    expect(await db.deviceReading.count({ where: { tenantId: t.id } })).toBe(1);
    expect(await db.readingAlert.count({ where: { tenantId: t.id } })).toBe(1);
    expect(await db.auditEvent.count({ where: { tenantId: t.id, action: 'connected_care.reading.ingested' } })).toBe(1);
    const failureReceipt = await db.deviceProviderSyncLog.findFirstOrThrow({ where: { tenantId: t.id, status: 'error' }, orderBy: { createdAt: 'desc' } });
    expect(failureReceipt).toMatchObject({ httpStatus: 409, readingsIngested: 0, alertsCreated: 0, signatureValid: true });
    expect(failureReceipt.payload).toMatchObject({ receivedCount: 2, invalidCount: 0, errorCode: 'reading_identity_or_authority_conflict', reconciliationRequired: true });
    expect(JSON.stringify(failureReceipt.payload)).not.toContain(externalRef);
    expect(JSON.stringify(failureReceipt.payload)).not.toContain('331');

    const correctedBatch = { readings: [collisionBatch.readings[0], original.readings[0]] };
    const correctedSigned = signWebhook(secret, correctedBatch);
    const corrected = await app.inject({ method: 'POST', url, headers: { 'content-type': 'application/json', 'x-cc-signature': correctedSigned.sig }, payload: correctedSigned.raw });
    expect(corrected.statusCode).toBe(200);
    expect(corrected.json()).toMatchObject({ ingested: 1, duplicates: 1, alertsCreated: 1, invalid: 0 });
    expect(await db.deviceReading.count({ where: { tenantId: t.id } })).toBe(2);
    expect(await db.readingAlert.count({ where: { tenantId: t.id } })).toBe(2);

    const replay = await app.inject({ method: 'POST', url, headers: { 'content-type': 'application/json', 'x-cc-signature': correctedSigned.sig }, payload: correctedSigned.raw });
    expect(replay.statusCode).toBe(200);
    expect(replay.json()).toMatchObject({ ingested: 0, duplicates: 2, alertsCreated: 0, invalid: 0 });
    expect(await db.deviceReading.count({ where: { tenantId: t.id } })).toBe(2);
    expect(await db.readingAlert.count({ where: { tenantId: t.id } })).toBe(2);
    const processed = await db.deviceProviderSyncLog.findFirstOrThrow({ where: { tenantId: t.id, status: 'processed' }, orderBy: { createdAt: 'desc' } });
    expect(processed).toMatchObject({ readingsIngested: 0, alertsCreated: 0, httpStatus: 200 });
  });

  it('rejects valid-plus-unknown and valid-plus-empty source batches before writes, then accepts a corrected retry', async () => {
    const t = await makeTenant('enterprise');
    const secret = `whsec-${randomUUID()}`;
    const externalRef = `normalization-batch-${randomUUID()}`;
    const url = `/v1/connected-care/${t.id}/providers/withings/webhook`;
    await configureDeviceProviderSecret(t.id, 'withings', secret);
    await app.inject({ method: 'POST', url: '/v1/connected-care/enrollments', headers: auth(tok(t.id, t.adminUserId)), payload: { patientId: t.patientId, providerKey: 'withings', externalRef } });

    const firstValid = { externalId: randomUUID(), patientExternalRef: externalRef, readingType: 'glucose', value: '340', numericValue: 340, unit: 'mg/dL', capturedAt: '2026-07-14T10:00:00.000Z' };
    const unknownBatch = { readings: [firstValid, { patientExternalRef: externalRef, readingType: 'sleep', value: '7 hours' }] };
    const unknownSigned = signWebhook(secret, unknownBatch);
    const unknown = await app.inject({ method: 'POST', url, headers: { 'content-type': 'application/json', 'x-cc-signature': unknownSigned.sig }, payload: unknownSigned.raw });
    expect(unknown.statusCode).toBe(200);
    expect(unknown.json()).toMatchObject({
      received: 2, valid: 1, invalid: 1, ingested: 0, rejected: true,
      errorCode: 'reading_normalization_failed', failures: [{ itemIndex: 1, code: 'unknown_reading_type' }],
    });
    expect(await db.deviceReading.count({ where: { tenantId: t.id } })).toBe(0);
    expect(await db.readingAlert.count({ where: { tenantId: t.id } })).toBe(0);
    const unknownReceipt = await db.deviceProviderSyncLog.findFirstOrThrow({ where: { tenantId: t.id, status: 'rejected' }, orderBy: { createdAt: 'desc' } });
    expect(unknownReceipt.payload).toMatchObject({
      receivedCount: 2, validCount: 1, invalidCount: 1,
      errorCode: 'reading_normalization_failed',
      failures: [{ itemIndex: 1, code: 'unknown_reading_type' }],
    });
    expect(JSON.stringify(unknownReceipt.payload)).not.toContain(externalRef);
    expect(JSON.stringify(unknownReceipt.payload)).not.toContain('7 hours');

    const secondValid = { externalId: randomUUID(), patientExternalRef: externalRef, readingType: 'glucose', value: '350', numericValue: 350, unit: 'mg/dL', capturedAt: '2026-07-15T10:00:00.000Z' };
    const emptyBatch = { readings: [secondValid, {}] };
    const emptySigned = signWebhook(secret, emptyBatch);
    const empty = await app.inject({ method: 'POST', url, headers: { 'content-type': 'application/json', 'x-cc-signature': emptySigned.sig }, payload: emptySigned.raw });
    expect(empty.statusCode).toBe(200);
    expect(empty.json()).toMatchObject({
      received: 2, valid: 1, invalid: 1, ingested: 0, rejected: true,
      errorCode: 'reading_normalization_failed', failures: [{ itemIndex: 1, code: 'empty_item' }],
    });
    expect(await db.deviceReading.count({ where: { tenantId: t.id } })).toBe(0);
    const emptyReceipt = await db.deviceProviderSyncLog.findFirstOrThrow({ where: { tenantId: t.id, status: 'rejected' }, orderBy: { createdAt: 'desc' } });
    expect(emptyReceipt.payload).toMatchObject({
      receivedCount: 2, validCount: 1, invalidCount: 1,
      errorCode: 'reading_normalization_failed',
      failures: [{ itemIndex: 1, code: 'empty_item' }],
    });
    expect(JSON.stringify(emptyReceipt.payload)).not.toContain(externalRef);

    const correctedPayload = { readings: [firstValid, secondValid] };
    const correctedSigned = signWebhook(secret, correctedPayload);
    const corrected = await app.inject({ method: 'POST', url, headers: { 'content-type': 'application/json', 'x-cc-signature': correctedSigned.sig }, payload: correctedSigned.raw });
    expect(corrected.statusCode).toBe(200);
    expect(corrected.json()).toMatchObject({ received: 2, valid: 2, invalid: 0, ingested: 2, alertsCreated: 2 });
    expect(await db.deviceReading.count({ where: { tenantId: t.id } })).toBe(2);
    expect(await db.readingAlert.count({ where: { tenantId: t.id } })).toBe(2);
  });

  it('rejects bad-string and numeric internal patient IDs as PHI-safe indexed normalization failures', async () => {
    const t = await makeTenant('enterprise');
    const secret = `whsec-${randomUUID()}`;
    const externalRef = `patient-id-validation-${randomUUID()}`;
    const url = `/v1/connected-care/${t.id}/providers/withings/webhook`;
    await configureDeviceProviderSecret(t.id, 'withings', secret);
    await app.inject({ method: 'POST', url: '/v1/connected-care/enrollments', headers: auth(tok(t.id, t.adminUserId)), payload: { patientId: t.patientId, providerKey: 'withings', externalRef } });
    const valid = { patientExternalRef: externalRef, readingType: 'glucose', value: '120', numericValue: 120, unit: 'mg/dL', capturedAt: '2026-07-16T10:00:00.000Z' };
    const invalidIds: unknown[] = [`not-a-uuid-${randomUUID()}`, 123456789];

    for (const invalidId of invalidIds) {
      const payload = { readings: [valid, { patientId: invalidId, readingType: 'glucose', value: '121', numericValue: 121, unit: 'mg/dL', capturedAt: '2026-07-16T10:01:00.000Z' }] };
      const signed = signWebhook(secret, payload);
      const response = await app.inject({ method: 'POST', url, headers: { 'content-type': 'application/json', 'x-cc-signature': signed.sig }, payload: signed.raw });
      expect(response.statusCode).toBe(200);
      expect(response.json()).toMatchObject({
        received: 2, valid: 1, invalid: 1, ingested: 0, alertsCreated: 0,
        rejected: true, errorCode: 'reading_normalization_failed',
        failures: [{ itemIndex: 1, code: 'invalid_patient_id' }],
      });
      expect(await db.deviceReading.count({ where: { tenantId: t.id } })).toBe(0);
      expect(await db.readingAlert.count({ where: { tenantId: t.id } })).toBe(0);
      const receipt = await db.deviceProviderSyncLog.findFirstOrThrow({ where: { tenantId: t.id, status: 'rejected' }, orderBy: { createdAt: 'desc' } });
      expect(receipt).toMatchObject({ readingsIngested: 0, alertsCreated: 0, httpStatus: 200 });
      expect(receipt.payload).toMatchObject({
        receivedCount: 2, validCount: 1, invalidCount: 1,
        errorCode: 'reading_normalization_failed',
        failures: [{ itemIndex: 1, code: 'invalid_patient_id' }],
      });
      expect(JSON.stringify(receipt.payload)).not.toContain(String(invalidId));
      expect(JSON.stringify(receipt.payload)).not.toContain(externalRef);
    }
  });

  it('canonicalizes enrollment authority so NFD and NFC webhook references resolve identically without cross-patient mapping', async () => {
    const t = await makeTenant('enterprise');
    const secret = `whsec-${randomUUID()}`;
    const originalNfd = `Cafe\u0301-${randomUUID()}`;
    const canonicalNfc = originalNfd.normalize('NFC');
    const admin = auth(tok(t.id, t.adminUserId));
    const url = `/v1/connected-care/${t.id}/providers/withings/webhook`;
    await configureDeviceProviderSecret(t.id, 'withings', secret);
    const enrollment = await app.inject({ method: 'POST', url: '/v1/connected-care/enrollments', headers: admin, payload: { patientId: t.patientId, providerKey: 'withings', externalRef: originalNfd } });
    expect(enrollment.statusCode).toBe(201);
    expect((await db.patientDeviceEnrollment.findFirstOrThrow({ where: { tenantId: t.id, patientId: t.patientId, providerKey: 'withings' } })).externalRef).toBe(canonicalNfc);

    const externalId = randomUUID();
    const reading = { externalId, readingType: 'glucose', value: '126', numericValue: 126, unit: 'mg/dL', capturedAt: '2026-07-18T10:00:00Z' };
    const originalSigned = signWebhook(secret, { readings: [{ ...reading, patientExternalRef: originalNfd }] });
    const originalResponse = await app.inject({ method: 'POST', url, headers: { 'content-type': 'application/json', 'x-cc-signature': originalSigned.sig }, payload: originalSigned.raw });
    expect(originalResponse.json()).toMatchObject({ ingested: 1, duplicates: 0, invalid: 0 });
    const equivalentSigned = signWebhook(secret, { readings: [{ ...reading, patientExternalRef: canonicalNfc }] });
    const equivalentResponse = await app.inject({ method: 'POST', url, headers: { 'content-type': 'application/json', 'x-cc-signature': equivalentSigned.sig }, payload: equivalentSigned.raw });
    expect(equivalentResponse.json()).toMatchObject({ ingested: 0, duplicates: 1, invalid: 0 });
    expect(await db.deviceReading.count({ where: { tenantId: t.id, patientId: t.patientId } })).toBe(1);

    const otherPatient = await db.patient.create({ data: { tenantId: t.id, branchId: t.branchId, firstName: 'Canonical', lastName: 'Collision', tags: [] }, select: { id: true } });
    const collision = await app.inject({ method: 'POST', url: '/v1/connected-care/enrollments', headers: admin, payload: { patientId: otherPatient.id, providerKey: 'withings', externalRef: canonicalNfc } });
    expect(collision.statusCode).toBe(409);
    const control = await app.inject({ method: 'POST', url: '/v1/connected-care/enrollments', headers: admin, payload: { patientId: otherPatient.id, providerKey: 'withings', externalRef: `unsafe\u200D-${randomUUID()}` } });
    expect(control.statusCode).toBe(400);
    expect(await db.patientDeviceEnrollment.count({ where: { tenantId: t.id, patientId: otherPatient.id } })).toBe(0);
  });

  it('rejects reactivation when a retained or equivalent canonical provider reference has been reassigned, without partial writes', async () => {
    const t = await makeTenant('enterprise');
    const admin = auth(tok(t.id, t.adminUserId));
    const originalNfd = `Reactivation-Cafe\u0301-${randomUUID()}`;
    const canonicalNfc = originalNfd.normalize('NFC');
    const reassignedPatient = await db.patient.create({
      data: { tenantId: t.id, branchId: t.branchId, firstName: 'Reassigned', lastName: 'Patient', tags: [] },
      select: { id: true },
    });
    const endedAt = new Date('2026-07-01T12:00:00.000Z');
    const ended = await db.patientDeviceEnrollment.create({
      data: {
        tenantId: t.id, patientId: t.patientId, branchId: t.branchId,
        providerKey: 'withings', programType: 'rpm', status: 'ended',
        externalRef: canonicalNfc, endedAt,
      },
    });
    const active = await db.patientDeviceEnrollment.create({
      data: {
        tenantId: t.id, patientId: reassignedPatient.id, branchId: t.branchId,
        providerKey: 'withings', programType: 'rpm', status: 'active',
        externalRef: canonicalNfc,
      },
    });
    const auditCountBefore = await db.auditEvent.count({
      where: { tenantId: t.id, resource: 'patientDeviceEnrollment', resourceId: ended.id },
    });

    const omitted = await app.inject({
      method: 'POST', url: '/v1/connected-care/enrollments', headers: admin,
      payload: { patientId: t.patientId, providerKey: 'withings' },
    });
    const equivalent = await app.inject({
      method: 'POST', url: '/v1/connected-care/enrollments', headers: admin,
      payload: { patientId: t.patientId, providerKey: 'withings', externalRef: originalNfd },
    });
    const patched = await app.inject({
      method: 'PATCH', url: `/v1/connected-care/enrollments/${ended.id}`, headers: admin,
      payload: { status: 'active' },
    });

    for (const response of [omitted, equivalent, patched]) {
      expect(response.statusCode).toBe(409);
      expect(response.json().message).toMatch(/provider mapping/i);
      expect(response.body).not.toContain(originalNfd);
      expect(response.body).not.toContain(canonicalNfc);
    }
    expect(await db.patientDeviceEnrollment.findUniqueOrThrow({ where: { id: ended.id } })).toMatchObject({
      status: 'ended', externalRef: canonicalNfc, endedAt,
    });
    expect(await db.patientDeviceEnrollment.findUniqueOrThrow({ where: { id: active.id } })).toMatchObject({
      status: 'active', externalRef: canonicalNfc, endedAt: null,
    });
    expect(await db.auditEvent.count({
      where: { tenantId: t.id, resource: 'patientDeviceEnrollment', resourceId: ended.id },
    })).toBe(auditCountBefore);

    expect((await app.inject({
      method: 'PATCH', url: `/v1/connected-care/enrollments/${active.id}`, headers: admin,
      payload: { status: 'ended' },
    })).statusCode).toBe(200);
    expect((await app.inject({
      method: 'PATCH', url: `/v1/connected-care/enrollments/${ended.id}`, headers: admin,
      payload: { status: 'active' },
    })).statusCode).toBe(200);
    expect(await db.patientDeviceEnrollment.findUniqueOrThrow({ where: { id: ended.id } })).toMatchObject({
      status: 'active', externalRef: canonicalNfc, endedAt: null,
    });
  });

  it('serializes concurrent canonical-reference reactivations so exactly one wins and the loser remains ended', async () => {
    const t = await makeTenant('enterprise');
    const admin = auth(tok(t.id, t.adminUserId));
    const canonicalRef = `concurrent-reactivation-${randomUUID()}`;
    const secondPatient = await db.patient.create({
      data: { tenantId: t.id, branchId: t.branchId, firstName: 'Concurrent', lastName: 'Patient', tags: [] },
      select: { id: true },
    });
    const endedAt = new Date('2026-07-02T12:00:00.000Z');
    const enrollments = await Promise.all([t.patientId, secondPatient.id].map(patientId => db.patientDeviceEnrollment.create({
      data: {
        tenantId: t.id, patientId, branchId: t.branchId,
        providerKey: 'withings', programType: 'rpm', status: 'ended',
        externalRef: canonicalRef, endedAt,
      },
      select: { id: true },
    })));

    const responses = await Promise.all(enrollments.map(enrollment => app.inject({
      method: 'PATCH', url: `/v1/connected-care/enrollments/${enrollment.id}`, headers: admin,
      payload: { status: 'active' },
    })));
    expect(responses.map(response => response.statusCode).sort()).toEqual([200, 409]);
    expect(responses.find(response => response.statusCode === 409)?.json().message).toMatch(/provider mapping/i);

    const rows = await db.patientDeviceEnrollment.findMany({
      where: { id: { in: enrollments.map(enrollment => enrollment.id) } },
      orderBy: { id: 'asc' },
    });
    expect(rows.filter(row => row.status === 'active')).toHaveLength(1);
    expect(rows.filter(row => row.status === 'ended')).toHaveLength(1);
    expect(rows.find(row => row.status === 'ended')).toMatchObject({ endedAt });
    expect(await db.auditEvent.count({
      where: {
        tenantId: t.id, action: 'connectedcare.enrollment.updated',
        resource: 'patientDeviceEnrollment', resourceId: { in: enrollments.map(enrollment => enrollment.id) },
      },
    })).toBe(1);
  });

  it('deterministically rejects timestamp-less retries and idempotently replays the same valid timestamp', async () => {
    const t = await makeTenant('enterprise');
    const secret = `whsec-${randomUUID()}`;
    const externalRef = `timestamp-required-${randomUUID()}`;
    const externalId = randomUUID();
    const url = `/v1/connected-care/${t.id}/providers/withings/webhook`;
    await configureDeviceProviderSecret(t.id, 'withings', secret);
    await app.inject({ method: 'POST', url: '/v1/connected-care/enrollments', headers: auth(tok(t.id, t.adminUserId)), payload: { patientId: t.patientId, providerKey: 'withings', externalRef } });

    const missingTimestamp = { readings: [{ externalId, patientExternalRef: externalRef, readingType: 'glucose', value: '125', numericValue: 125, unit: 'mg/dL' }] };
    const missingSigned = signWebhook(secret, missingTimestamp);
    for (let attempt = 0; attempt < 2; attempt++) {
      const response = await app.inject({ method: 'POST', url, headers: { 'content-type': 'application/json', 'x-cc-signature': missingSigned.sig }, payload: missingSigned.raw });
      expect(response.statusCode).toBe(200);
      expect(response.json()).toMatchObject({
        received: 1, valid: 0, invalid: 1, ingested: 0, duplicates: 0,
        rejected: true, errorCode: 'reading_normalization_failed',
        failures: [{ itemIndex: 0, code: 'missing_captured_at' }],
      });
    }
    expect(await db.deviceReading.count({ where: { tenantId: t.id } })).toBe(0);
    const rejectedReceipts = await db.deviceProviderSyncLog.findMany({ where: { tenantId: t.id, status: 'rejected' }, orderBy: { createdAt: 'asc' } });
    expect(rejectedReceipts).toHaveLength(2);
    for (const receipt of rejectedReceipts) {
      expect(receipt.payload).toMatchObject({
        receivedCount: 1, validCount: 0, invalidCount: 1,
        errorCode: 'reading_normalization_failed',
        failures: [{ itemIndex: 0, code: 'missing_captured_at' }],
      });
      expect(JSON.stringify(receipt.payload)).not.toContain(externalRef);
    }

    const validTimestamp = { readings: [{ ...missingTimestamp.readings[0], capturedAt: '2026-07-17T10:00:00.000Z' }] };
    const validSigned = signWebhook(secret, validTimestamp);
    const ingested = await app.inject({ method: 'POST', url, headers: { 'content-type': 'application/json', 'x-cc-signature': validSigned.sig }, payload: validSigned.raw });
    expect(ingested.statusCode).toBe(200);
    expect(ingested.json()).toMatchObject({ received: 1, valid: 1, invalid: 0, ingested: 1, duplicates: 0 });
    const replay = await app.inject({ method: 'POST', url, headers: { 'content-type': 'application/json', 'x-cc-signature': validSigned.sig }, payload: validSigned.raw });
    expect(replay.statusCode).toBe(200);
    expect(replay.json()).toMatchObject({ received: 1, valid: 1, invalid: 0, ingested: 0, duplicates: 1 });
    expect(await db.deviceReading.count({ where: { tenantId: t.id } })).toBe(1);
  });

  it('durably rejects ambiguous identifiers and non-RFC3339 or rollover timestamps without retaining input values', async () => {
    const t = await makeTenant('enterprise');
    const secret = `whsec-${randomUUID()}`;
    const externalRef = `strict-boundary-${randomUUID()}`;
    const ambiguousRef = `patient\u200Dsecret-${randomUUID()}`;
    const url = `/v1/connected-care/${t.id}/providers/withings/webhook`;
    await configureDeviceProviderSecret(t.id, 'withings', secret);
    await app.inject({ method: 'POST', url: '/v1/connected-care/enrollments', headers: auth(tok(t.id, t.adminUserId)), payload: { patientId: t.patientId, providerKey: 'withings', externalRef } });
    const signed = signWebhook(secret, { readings: [
      { patientExternalRef: externalRef, readingType: 'glucose', value: '120', numericValue: 120, unit: 'mg/dL', capturedAt: '2026-07-20T10:00:00Z' },
      { patientExternalRef: externalRef, readingType: 'glucose', value: '121', numericValue: 121, unit: 'mg/dL', capturedAt: '2026-07-20T10:01:00' },
      { patientExternalRef: externalRef, readingType: 'glucose', value: '122', numericValue: 122, unit: 'mg/dL', capturedAt: '2026-02-30T10:02:00Z' },
      { patientExternalRef: ambiguousRef, readingType: 'glucose', value: '123', numericValue: 123, unit: 'mg/dL', capturedAt: '2026-07-20T10:03:00Z' },
      { patientExternalRef: `patient\u0085secret-${randomUUID()}`, readingType: 'glucose', value: '124', numericValue: 124, unit: 'mg/dL', capturedAt: '2026-07-20T10:04:00Z' },
    ] });
    const response = await app.inject({ method: 'POST', url, headers: { 'content-type': 'application/json', 'x-cc-signature': signed.sig }, payload: signed.raw });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      received: 5, valid: 1, invalid: 4, ingested: 0, alertsCreated: 0,
      rejected: true, errorCode: 'reading_normalization_failed',
      failures: [
        { itemIndex: 1, code: 'invalid_captured_at' },
        { itemIndex: 2, code: 'invalid_captured_at' },
        { itemIndex: 3, code: 'invalid_external_identifier' },
        { itemIndex: 4, code: 'invalid_external_identifier' },
      ],
    });
    expect(await db.deviceReading.count({ where: { tenantId: t.id } })).toBe(0);
    const receipt = await db.deviceProviderSyncLog.findFirstOrThrow({ where: { tenantId: t.id, status: 'rejected' }, orderBy: { createdAt: 'desc' } });
    expect(receipt.payload).toMatchObject({
      receivedCount: 5, validCount: 1, invalidCount: 4,
      errorCode: 'reading_normalization_failed',
    });
    expect(JSON.stringify(receipt.payload)).not.toContain(externalRef);
    expect(JSON.stringify(receipt.payload)).not.toContain(ambiguousRef);
  });

  it('excludes staff manual/import readings from device-day evidence and deduplicates retries', async () => {
    const t = await makeTenant('enterprise');
    const admin = auth(tok(t.id, t.adminUserId));
    await app.inject({ method: 'POST', url: '/v1/connected-care/enrollments', headers: admin, payload: { patientId: t.patientId, providerKey: 'manual' } });
    await app.inject({ method: 'POST', url: '/v1/connected-care/consent', headers: admin, payload: rpmConsentPayload(t.patientId, true, 'written') });
    const clientEventId = randomUUID();
    const payload = { clientEventId, patientId: t.patientId, readingType: 'glucose', value: '330', numericValue: 330, unit: 'mg/dL', source: 'manual' };
    const first = await app.inject({ method: 'POST', url: '/v1/monitoring/readings/ingest', headers: admin, payload });
    const retry = await app.inject({ method: 'POST', url: '/v1/monitoring/readings/ingest', headers: admin, payload });
    expect(first.statusCode).toBe(201);
    expect(retry.statusCode).toBe(200);
    expect(retry.json()).toMatchObject({ readingId: first.json().readingId, alertId: first.json().alertId, deduplicated: true });
    expect(await db.deviceReading.count({ where: { tenantId: t.id } })).toBe(1);
    expect(await db.readingAlert.count({ where: { tenantId: t.id } })).toBe(1);

    const changedValue = await app.inject({ method: 'POST', url: '/v1/monitoring/readings/ingest', headers: admin, payload: { ...payload, value: '331', numericValue: 331 } });
    expect(changedValue.statusCode).toBe(409);
    const otherPatient = await db.patient.create({ data: { tenantId: t.id, branchId: t.branchId, firstName: 'Manual', lastName: 'Collision', lifecycleStage: 'NEW' } });
    const crossPatient = await app.inject({ method: 'POST', url: '/v1/monitoring/readings/ingest', headers: admin, payload: { ...payload, patientId: otherPatient.id } });
    expect(crossPatient.statusCode).toBe(409);
    expect(await db.deviceReading.count({ where: { tenantId: t.id } })).toBe(1);

    const row = (await app.inject({ method: 'GET', url: '/v1/connected-care/rpm-readiness', headers: admin })).json()[0];
    expect(row).toMatchObject({ readingDays: 0, qualifyingReadingCount: 0, excludedReadingCount: 1 });
    const ingestAudit = await db.auditEvent.findFirstOrThrow({ where: { tenantId: t.id, action: 'monitoring.reading.ingested', resourceId: first.json().readingId } });
    expect(ingestAudit.metadata).toMatchObject({
      clientEventId, source: 'manual', provenance: 'staff_entered_unverified_device_transmission',
      referencePeriod: '2026-07', periodTimeZone: 'UTC',
      periodStart: '2026-07-01T00:00:00.000Z', periodEndExclusive: '2026-08-01T00:00:00.000Z',
      evidenceAsOf: RPM_TEST_REFERENCE_TIME.toISOString(),
    });
  });

  it('computes RPM readiness with consent + signoff and exposes the requirement checklist', async () => {
    const t = await makeTenant('enterprise');
    const admin = tok(t.id, t.adminUserId);
    await app.inject({ method: 'POST', url: '/v1/connected-care/enrollments', headers: auth(admin), payload: { patientId: t.patientId, providerKey: 'manual' } });
    await app.inject({ method: 'POST', url: '/v1/connected-care/consent', headers: auth(admin), payload: rpmConsentPayload(t.patientId, true, 'written') });

    const readiness = JSON.parse((await app.inject({ method: 'GET', url: '/v1/connected-care/rpm-readiness', headers: auth(admin) })).body);
    expect(readiness.length).toBe(1);
    // Fresh patient has no qualifying device transmissions yet.
    expect(readiness[0].status).toBe('MISSING_REQUIREMENTS');
    expect(readiness[0].requirements.some((r: { key: string; met: boolean }) => r.key === 'reading_days' && !r.met)).toBe(true);
    expect(readiness[0].referencePeriod).toMatchObject({ key: '2026-07', timeZone: 'UTC' });
    expect(readiness[0].referencePeriod.asOf).toBe(RPM_TEST_REFERENCE_TIME.toISOString());
    expect(readiness[0].evidenceVersion).toBe('rpm-evidence-completeness-v3');
    expect(readiness[0].evidenceHash).toMatch(/^[a-f0-9]{64}$/);

    // Fail closed: an under-qualified record cannot capture provider signoff.
    const signed = await signoffRpm(t.patientId, auth(tok(t.id, t.providerUserId)));
    expect(signed.statusCode).toBe(409);
    expect(signed.json().message).toContain('complete current evidence');
    const stored = await db.rPMBillingReadiness.findFirstOrThrow({ where: { tenantId: t.id, patientId: t.patientId } });
    expect(stored.providerSignoffAt).toBeNull();
    expect(stored.providerSignoffEvidenceHash).toBeNull();
    expect(await db.auditEvent.count({ where: { tenantId: t.id, action: 'connectedcare.rpm.signoff', resourceId: t.patientId } })).toBe(0);
  });

  it('binds provider signoff to current evidence, invalidates it after evidence mutation, and requires re-signoff', async () => {
    const t = await makeTenant('enterprise');
    const { admin, firstReviewStartedAt } = await prepareCompleteRpmEvidence(t);
    const provider = auth(tok(t.id, t.providerUserId));

    const period = rpmPeriodBounds(new Date());
    await db.rPMBillingReadiness.update({
      where: { tenantId_patientId_periodStart: { tenantId: t.id, patientId: t.patientId, periodStart: period.start } },
      data: { readingDays: 999, reviewMinutes: 999, communicationFlag: false },
    });

    const signed = await signoffRpm(t.patientId, provider);
    expect(signed.statusCode).toBe(200);
    expect(signed.json().status).toBe('READY');
    const firstSnapshot = await db.rPMBillingReadiness.findFirstOrThrow({ where: { tenantId: t.id, patientId: t.patientId } });
    expect(firstSnapshot.providerSignoffUserId).toBe(t.providerUserId);
    expect(firstSnapshot.providerSignoffEvidenceVersion).toBe('rpm-evidence-completeness-v3');
    expect(firstSnapshot.providerSignoffEvidenceHash).toMatch(/^[a-f0-9]{64}$/);
    expect(firstSnapshot).toMatchObject({ readingDays: 16, reviewMinutes: 20, communicationFlag: true });
    const signoffAudit = await db.auditEvent.findFirstOrThrow({ where: { tenantId: t.id, action: 'connectedcare.rpm.signoff', resourceId: t.patientId } });
    expect(signoffAudit.metadata).toMatchObject({
      source: 'authenticated_provider_review', provenance: 'canonical_evidence_hash_acknowledgement',
      referencePeriod: '2026-07', periodTimeZone: 'UTC',
      periodStart: '2026-07-01T00:00:00.000Z', periodEndExclusive: '2026-08-01T00:00:00.000Z',
      evidenceAsOf: RPM_TEST_REFERENCE_TIME.toISOString(),
    });

    const mutationEndedAt = firstReviewStartedAt;
    const mutationStartedAt = new Date(mutationEndedAt.getTime() - 60_000);
    const mutation = await app.inject({
      method: 'PATCH',
      url: `/v1/connected-care/rpm-readiness/${t.patientId}/review`,
      headers: admin,
      payload: {
        reviewEventId: randomUUID(),
        sourceRef: `ehr-${randomUUID()}`,
        provenance: 'EHR_TIMER',
        startedAt: mutationStartedAt,
        endedAt: mutationEndedAt,
        communicationFlag: true,
      },
    });
    expect(mutation.statusCode).toBe(200);
    expect(mutation.json().status).toBe('NEEDS_REVIEW');
    const invalidated = await db.rPMBillingReadiness.findFirstOrThrow({ where: { tenantId: t.id, patientId: t.patientId } });
    expect(invalidated.providerSignoffUserId).toBeNull();
    expect(invalidated.providerSignoffAt).toBeNull();
    expect(invalidated.providerSignoffEvidenceVersion).toBeNull();
    expect(invalidated.providerSignoffEvidenceHash).toBeNull();
    const invalidationAudit = await db.auditEvent.findFirstOrThrow({ where: { tenantId: t.id, action: 'connectedcare.rpm.signoff_invalidated', resourceId: t.patientId }, orderBy: { occurredAt: 'desc' } });
    expect(invalidationAudit.metadata).toMatchObject({
      reason: 'review_evidence_mutated', priorEvidenceHash: firstSnapshot.providerSignoffEvidenceHash,
      source: 'evidence_mutation', provenance: 'review_evidence_mutated',
      referencePeriod: '2026-07', periodTimeZone: 'UTC',
      periodStart: '2026-07-01T00:00:00.000Z', periodEndExclusive: '2026-08-01T00:00:00.000Z',
      evidenceAsOf: RPM_TEST_REFERENCE_TIME.toISOString(),
    });

    const staleEvidence = await app.inject({
      method: 'POST', url: `/v1/connected-care/rpm-readiness/${t.patientId}/signoff`, headers: provider,
      payload: { expectedEvidenceVersion: firstSnapshot.providerSignoffEvidenceVersion, expectedEvidenceHash: firstSnapshot.providerSignoffEvidenceHash },
    });
    expect(staleEvidence.statusCode).toBe(409);
    expect(staleEvidence.json().message).toContain('changed after provider review');
    const reSigned = await signoffRpm(t.patientId, provider);
    expect(reSigned.statusCode).toBe(200);
    expect(reSigned.json().status).toBe('READY');
    const renewed = await db.rPMBillingReadiness.findFirstOrThrow({ where: { tenantId: t.id, patientId: t.patientId } });
    expect(renewed.providerSignoffEvidenceHash).toMatch(/^[a-f0-9]{64}$/);
    expect(renewed.providerSignoffEvidenceHash).not.toBe(firstSnapshot.providerSignoffEvidenceHash);
    expect(await db.auditEvent.count({ where: { tenantId: t.id, action: 'connectedcare.rpm.signoff', resourceId: t.patientId } })).toBe(2);
  });

  it('ignores forged readiness aggregates and makes AI/monitoring consumers recompute current evidence', async () => {
    const t = await makeTenant('enterprise');
    const { admin } = await prepareRpmBaseEvidence(t);
    const period = rpmPeriodBounds(new Date());
    await inTenant(t, () => computeAndStoreRpmReadiness(t.id, t.patientId, new Date()));
    await db.rPMBillingReadiness.update({
      where: { tenantId_patientId_periodStart: { tenantId: t.id, patientId: t.patientId, periodStart: period.start } },
      data: { reviewMinutes: 999, communicationFlag: true, status: 'READY' },
    });

    const refused = await signoffRpm(t.patientId, auth(tok(t.id, t.providerUserId)));
    expect(refused.statusCode).toBe(409);
    expect(refused.json().message).toContain('20 clinical review minutes');
    expect(refused.json().message).toContain('Patient communication');

    const snapshot = await inTenant(t, () => aiContextBuilder.buildOperationalSnapshot(t.id));
    expect(snapshot.metrics.find(metric => metric.metric === 'rpm_evidence_provider_reviewed')?.value).toBe(0);
    const briefing = await app.inject({ method: 'GET', url: '/v1/monitoring/morning-briefing', headers: admin });
    expect(briefing.statusCode).toBe(200);
    expect(briefing.json().counts.rpmEvidenceProviderReviewed).toBe(0);
    const corrected = await db.rPMBillingReadiness.findUniqueOrThrow({ where: { tenantId_patientId_periodStart: { tenantId: t.id, patientId: t.patientId, periodStart: period.start } } });
    expect(corrected).toMatchObject({ reviewMinutes: 0, communicationFlag: false, status: 'MISSING_REQUIREMENTS' });
  });

  it('keeps evidence stable within a UTC billing month and rolls over without consuming historical READY rows', async () => {
    const t = await makeTenant('enterprise');
    await prepareCompleteRpmEvidence(t);
    const provider = auth(tok(t.id, t.providerUserId));
    expect((await signoffRpm(t.patientId, provider)).json().status).toBe('READY');
    const asOf = new Date();
    const currentPeriod = rpmPeriodBounds(asOf);
    const initial = await inTenant(t, () => computeAndStoreRpmReadiness(t.id, t.patientId, asOf));
    const laterThisMonth = new Date(Math.min(currentPeriod.end.getTime() - 1, asOf.getTime() + 24 * 60 * 60_000));
    const samePeriod = await inTenant(t, () => computeAndStoreRpmReadiness(t.id, t.patientId, laterThisMonth));
    expect(samePeriod.period.start.toISOString()).toBe(currentPeriod.start.toISOString());
    expect(samePeriod.result.status).toBe('READY');
    expect(samePeriod.evidence.hash).toBe(initial.evidence.hash);
    expect(samePeriod.evidence.reviewMinutes).toBe(20);
    expect(samePeriod.evidence.communicationFlag).toBe(true);

    const nextMonth = new Date(currentPeriod.end.getTime() + 60_000);
    const rolled = await inTenant(t, () => computeAndStoreRpmReadiness(t.id, t.patientId, nextMonth));
    expect(rolled.period.start.toISOString()).toBe(currentPeriod.end.toISOString());
    expect(rolled.result.status).toBe('MISSING_REQUIREMENTS');
    expect(rolled.evidence.reviewMinutes).toBe(0);
    expect(rolled.evidence.communicationFlag).toBe(false);
    expect(await inTenant(t, () => countProviderReviewedRpmEvidencePatients(t.id, nextMonth))).toBe(0);

    const historical = await db.rPMBillingReadiness.findUniqueOrThrow({ where: { tenantId_patientId_periodStart: { tenantId: t.id, patientId: t.patientId, periodStart: currentPeriod.start } } });
    const current = await db.rPMBillingReadiness.findUniqueOrThrow({ where: { tenantId_patientId_periodStart: { tenantId: t.id, patientId: t.patientId, periodStart: rolled.period.start } } });
    expect(historical.status).toBe('READY');
    expect(current.status).toBe('MISSING_REQUIREMENTS');
  });

  it('invalidates READY atomically when the offline detector mutates an enrolled device and remains race-safe with signoff', async () => {
    const t = await makeTenant('enterprise');
    const now = new Date();
    const device = await db.device.create({ data: { tenantId: t.id, branchId: t.branchId, name: 'RPM Monitor', deviceType: 'vitals_monitor', status: 'online', active: true, lastSeenAt: new Date(now.getTime() - 48 * 60 * 60_000) } });
    const { admin } = await prepareCompleteRpmEvidence(t, device.id);
    const provider = auth(tok(t.id, t.providerUserId));
    expect((await signoffRpm(t.patientId, provider)).json().status).toBe('READY');

    const detected = await detectOfflineDevices(t.id, 24, now);
    expect(detected.flipped).toBe(1);
    const period = rpmPeriodBounds(now);
    const invalidated = await db.rPMBillingReadiness.findUniqueOrThrow({ where: { tenantId_patientId_periodStart: { tenantId: t.id, patientId: t.patientId, periodStart: period.start } } });
    expect(invalidated).toMatchObject({ status: 'NEEDS_REVIEW', providerSignoffAt: null, providerSignoffEvidenceHash: null });
    expect(await db.auditEvent.count({ where: { tenantId: t.id, action: 'connectedcare.rpm.signoff_invalidated', resourceId: t.patientId, metadata: { path: ['reason'], equals: 'offline_detector_device_status_mutated' } } })).toBe(1);

    expect((await signoffRpm(t.patientId, provider)).json().status).toBe('READY');
    const online = await app.inject({ method: 'PATCH', url: `/v1/devices/${device.id}`, headers: admin, payload: { status: 'online' } });
    expect(online.statusCode).toBe(200);
    expect((await signoffRpm(t.patientId, provider)).json().status).toBe('READY');
    const detectorNow = new Date(now.getTime() + 25 * 60 * 60_000);
    const [raceDetection, raceSignoff] = await Promise.all([
      detectOfflineDevices(t.id, 24, detectorNow),
      signoffRpm(t.patientId, provider),
    ]);
    expect(raceDetection.flipped).toBe(1);
    expect(raceSignoff.statusCode).toBe(200);
    const finalRow = await db.rPMBillingReadiness.findUniqueOrThrow({ where: { tenantId_patientId_periodStart: { tenantId: t.id, patientId: t.patientId, periodStart: period.start } } });
    const finalEvidence = await inTenant(t, () => db.$transaction(tx => buildRpmEvidenceSnapshot(tx, t.id, t.patientId, rpmPeriodBounds(new Date()))));
    if (finalRow.providerSignoffAt) {
      expect(finalRow.status).toBe('READY');
      expect(finalRow.providerSignoffEvidenceHash).toBe(finalEvidence.hash);
    } else {
      expect(finalRow.status).toBe('NEEDS_REVIEW');
    }
  });

  it('invalidates the historical evidence period containing a late backdated reading', async () => {
    const t = await makeTenant('enterprise');
    const { admin } = await prepareRpmBaseEvidence(t);
    const currentPeriod = rpmPeriodBounds(new Date());
    const priorAsOf = new Date(currentPeriod.start.getTime() - 60_000);
    const priorPeriod = rpmPeriodBounds(priorAsOf);
    await db.rPMBillingReadiness.create({ data: {
      tenantId: t.id, patientId: t.patientId,
      periodStart: priorPeriod.start, periodEnd: priorPeriod.end,
      status: 'READY', providerSignoffUserId: t.providerUserId,
      providerSignoffAt: priorAsOf,
      providerSignoffEvidenceVersion: 'rpm-evidence-completeness-v3',
      providerSignoffEvidenceHash: 'a'.repeat(64),
    } });
    const lateReading = await app.inject({
      method: 'POST', url: '/v1/monitoring/readings/ingest', headers: admin,
      payload: { clientEventId: randomUUID(), patientId: t.patientId, readingType: 'weight', value: '81', numericValue: 81, unit: 'kg', capturedAt: new Date(priorPeriod.end.getTime() - 24 * 60 * 60_000), source: 'manual' },
    });
    expect(lateReading.statusCode).toBe(201);
    const historical = await db.rPMBillingReadiness.findUniqueOrThrow({ where: { tenantId_patientId_periodStart: { tenantId: t.id, patientId: t.patientId, periodStart: priorPeriod.start } } });
    expect(historical).toMatchObject({ status: 'NEEDS_REVIEW', providerSignoffAt: null, providerSignoffEvidenceHash: null });
    expect(await db.auditEvent.count({ where: { tenantId: t.id, action: 'connectedcare.rpm.signoff_invalidated', resourceId: t.patientId, metadata: { path: ['reason'], equals: 'device_reading_evidence_mutated' } } })).toBeGreaterThan(0);
  });

  it('enforces branch scope for enrollment mutations, consent, review evidence, and readiness', async () => {
    const t = await makeTenant('enterprise');
    const otherBranch = await db.branch.create({ data: { tenantId: t.id, name: 'other', location: 'y' } });
    const manager = await db.user.create({ data: { tenantId: t.id, branchId: otherBranch.id, role: 'MANAGER', active: true, email: `m-${randomUUID()}@it.test`, displayName: 'Other manager' } });
    const restricted = auth(tok(t.id, manager.id));
    const enrollment = await db.patientDeviceEnrollment.create({ data: { tenantId: t.id, patientId: t.patientId, branchId: t.branchId, providerKey: 'manual', programType: 'rpm', status: 'active' } });

    expect((await app.inject({ method: 'PATCH', url: `/v1/connected-care/enrollments/${enrollment.id}`, headers: restricted, payload: { status: 'paused' } })).statusCode).toBe(403);
    expect((await app.inject({ method: 'GET', url: `/v1/connected-care/consent?patientId=${t.patientId}`, headers: restricted })).statusCode).toBe(403);
    expect((await app.inject({ method: 'POST', url: '/v1/connected-care/consent', headers: restricted, payload: rpmConsentPayload(t.patientId, true, 'verbal') })).statusCode).toBe(403);
    const endedAt = new Date();
    const startedAt = new Date(endedAt.getTime() - 10 * 60_000);
    expect((await app.inject({ method: 'PATCH', url: `/v1/connected-care/rpm-readiness/${t.patientId}/review`, headers: restricted, payload: { reviewEventId: randomUUID(), sourceRef: `ehr-${randomUUID()}`, provenance: 'EHR_TIMER', startedAt, endedAt } })).statusCode).toBe(403);
    const readiness = await app.inject({ method: 'GET', url: '/v1/connected-care/rpm-readiness', headers: restricted });
    expect(readiness.statusCode).toBe(200);
    expect(JSON.parse(readiness.body)).toEqual([]);
  });

  it('revalidates patient lifecycle under lock for enrollment, consent, review, and signoff archive races', async () => {
    const enrollmentTenant = await makeTenant('enterprise');
    const enrollmentAdmin = auth(tok(enrollmentTenant.id, enrollmentTenant.adminUserId));
    const racedEnrollment = await racePatientArchive(enrollmentTenant, () => app.inject({
      method: 'POST', url: '/v1/connected-care/enrollments', headers: enrollmentAdmin,
      payload: { patientId: enrollmentTenant.patientId, providerKey: 'withings' },
    }));
    expect(racedEnrollment.statusCode).toBe(409);
    expect(racedEnrollment.json()).toMatchObject({ error: 'patient_lifecycle_changed' });
    expect(await db.patientDeviceEnrollment.count({ where: { tenantId: enrollmentTenant.id, patientId: enrollmentTenant.patientId } })).toBe(0);

    const consentTenant = await makeTenant('enterprise');
    await db.patientDeviceEnrollment.create({ data: { tenantId: consentTenant.id, patientId: consentTenant.patientId, branchId: consentTenant.branchId, providerKey: 'withings', programType: 'rpm', status: 'active' } });
    const consentAdmin = auth(tok(consentTenant.id, consentTenant.adminUserId));
    const racedConsent = await racePatientArchive(consentTenant, () => app.inject({
      method: 'POST', url: '/v1/connected-care/consent', headers: consentAdmin,
      payload: rpmConsentPayload(consentTenant.patientId, true, 'written'),
    }));
    expect(racedConsent.statusCode).toBe(409);
    expect(racedConsent.json()).toMatchObject({ error: 'patient_lifecycle_changed' });
    expect(await db.patientConsent.count({ where: { tenantId: consentTenant.id, patientId: consentTenant.patientId } })).toBe(0);

    const communicationTenant = await makeTenant('enterprise');
    const communicationAdmin = auth(tok(communicationTenant.id, communicationTenant.adminUserId));
    const racedCommunicationConsent = await racePatientArchive(communicationTenant, () => app.inject({
      method: 'POST', url: '/v1/connected-care/consent', headers: communicationAdmin,
      payload: { patientId: communicationTenant.patientId, consentType: 'communication', granted: true, method: 'written' },
    }));
    expect(racedCommunicationConsent.statusCode).toBe(409);
    expect(racedCommunicationConsent.json()).toMatchObject({ error: 'patient_lifecycle_changed' });
    expect(await db.patientConsent.count({ where: { tenantId: communicationTenant.id, patientId: communicationTenant.patientId } })).toBe(0);

    const reviewTenant = await makeTenant('enterprise');
    await db.patientDeviceEnrollment.create({ data: { tenantId: reviewTenant.id, patientId: reviewTenant.patientId, branchId: reviewTenant.branchId, providerKey: 'withings', programType: 'rpm', status: 'active' } });
    const reviewAdmin = auth(tok(reviewTenant.id, reviewTenant.adminUserId));
    const reviewEventId = randomUUID();
    const reviewEnd = new Date();
    const racedReview = await racePatientArchive(reviewTenant, () => app.inject({
      method: 'PATCH', url: `/v1/connected-care/rpm-readiness/${reviewTenant.patientId}/review`, headers: reviewAdmin,
      payload: { reviewEventId, sourceRef: `ehr-${randomUUID()}`, provenance: 'EHR_TIMER', startedAt: new Date(reviewEnd.getTime() - 60_000), endedAt: reviewEnd },
    }));
    expect(racedReview.statusCode).toBe(409);
    expect(racedReview.json()).toMatchObject({ error: 'patient_lifecycle_changed' });
    expect(await db.auditEvent.count({ where: { tenantId: reviewTenant.id, action: 'connectedcare.rpm.review_evidence_recorded', resourceId: reviewEventId } })).toBe(0);

    const signoffTenant = await makeTenant('enterprise');
    await db.patientDeviceEnrollment.create({ data: { tenantId: signoffTenant.id, patientId: signoffTenant.patientId, branchId: signoffTenant.branchId, providerKey: 'withings', programType: 'rpm', status: 'active' } });
    const provider = auth(tok(signoffTenant.id, signoffTenant.providerUserId));
    const racedSignoff = await racePatientArchive(signoffTenant, () => app.inject({
      method: 'POST', url: `/v1/connected-care/rpm-readiness/${signoffTenant.patientId}/signoff`, headers: provider,
      payload: { expectedEvidenceVersion: 'rpm-evidence-completeness-v3', expectedEvidenceHash: 'a'.repeat(64) },
    }));
    expect(racedSignoff.statusCode).toBe(409);
    expect(racedSignoff.json()).toMatchObject({ error: 'patient_lifecycle_changed' });
    expect(await db.auditEvent.count({ where: { tenantId: signoffTenant.id, action: 'connectedcare.rpm.signoff', resourceId: signoffTenant.patientId } })).toBe(0);
  });

  it('rejects enrollment admitted before a concurrent patient branch handoff commits', async () => {
    const t = await makeTenant('enterprise');
    const destination = await db.branch.create({ data: { tenantId: t.id, name: 'handoff-destination', location: 'remote' } });
    const admin = auth(tok(t.id, t.adminUserId));
    const response = await racePatientHandoff(t, destination.id, () => app.inject({
      method: 'POST', url: '/v1/connected-care/enrollments', headers: admin,
      payload: { patientId: t.patientId, providerKey: 'withings' },
    }));
    expect(response.statusCode).toBe(409);
    expect(response.json()).toMatchObject({ error: 'patient_lifecycle_changed' });
    expect(await db.patientDeviceEnrollment.count({ where: { tenantId: t.id, patientId: t.patientId } })).toBe(0);
  });

  it('atomically ends RPM state on patient archive and quarantines dirty archived enrollments from aggregates', async () => {
    const t = await makeTenant('enterprise');
    const admin = auth(tok(t.id, t.adminUserId));
    const enrollment = await db.patientDeviceEnrollment.create({ data: { tenantId: t.id, patientId: t.patientId, branchId: t.branchId, providerKey: 'withings', programType: 'rpm', status: 'active' } });
    const period = rpmPeriodBounds(new Date());
    await db.rPMBillingReadiness.create({ data: {
      tenantId: t.id, patientId: t.patientId, periodStart: period.start, periodEnd: period.end,
      status: 'READY', providerSignoffUserId: t.providerUserId, providerSignoffAt: new Date(),
      providerSignoffEvidenceVersion: 'rpm-evidence-completeness-v3', providerSignoffEvidenceHash: 'a'.repeat(64),
    } });
    const historicalPeriod = rpmPeriodBounds(new Date('2026-06-15T12:00:00.000Z'));
    const historical = await db.rPMBillingReadiness.create({ data: {
      tenantId: t.id, patientId: t.patientId, periodStart: historicalPeriod.start, periodEnd: historicalPeriod.end,
      status: 'READY', providerSignoffUserId: t.providerUserId, providerSignoffAt: historicalPeriod.asOf,
      providerSignoffEvidenceVersion: 'rpm-evidence-completeness-v3', providerSignoffEvidenceHash: 'b'.repeat(64),
    } });
    const futurePeriod = rpmPeriodBounds(new Date('2026-08-15T12:00:00.000Z'));
    const dirtyFuturePeriodStart = new Date('2026-08-15T12:00:00.000Z');
    await db.rPMBillingReadiness.create({ data: {
      // Deliberately retain a pre-canonical dirty period start. Archive must
      // still invalidate by row id while auditing the exact canonical UTC month.
      tenantId: t.id, patientId: t.patientId, periodStart: dirtyFuturePeriodStart, periodEnd: futurePeriod.end,
      status: 'READY', providerSignoffUserId: t.providerUserId, providerSignoffAt: new Date(),
      providerSignoffEvidenceVersion: 'rpm-evidence-completeness-v3', providerSignoffEvidenceHash: 'c'.repeat(64),
    } });

    const archived = await app.inject({ method: 'DELETE', url: `/v1/patients/${t.patientId}`, headers: admin });
    expect(archived.statusCode).toBe(200);
    expect(await db.patientDeviceEnrollment.findUniqueOrThrow({ where: { id: enrollment.id } })).toMatchObject({ status: 'ended' });
    const quarantined = await db.rPMBillingReadiness.findFirstOrThrow({ where: { tenantId: t.id, patientId: t.patientId, periodStart: period.start } });
    expect(quarantined).toMatchObject({ status: 'MISSING_REQUIREMENTS', providerSignoffAt: null, providerSignoffEvidenceHash: null, missingRequirements: ['Patient archived'] });
    expect(await db.rPMBillingReadiness.findUniqueOrThrow({ where: { id: historical.id } })).toMatchObject({ status: 'READY', providerSignoffAt: historicalPeriod.asOf, providerSignoffEvidenceHash: 'b'.repeat(64) });
    const archiveAudit = await db.auditEvent.findFirstOrThrow({ where: { tenantId: t.id, action: 'patient.deleted', resourceId: t.patientId } });
    expect(archiveAudit.metadata).toMatchObject({ patientDeviceEnrollmentsEnded: 1, rpmReadinessRowsQuarantined: 2, rpmSignedReadinessRowsInvalidated: 2, portalAccessDisabled: true });
    const archivedAt = new Date((archiveAudit.metadata as { archivedAt: string }).archivedAt);
    const signoffInvalidations = await db.auditEvent.findMany({
      where: { tenantId: t.id, action: 'rpm.provider_signoff_invalidated', resourceId: t.patientId },
      orderBy: { occurredAt: 'asc' },
    });
    expect(signoffInvalidations).toHaveLength(2);
    const invalidationMetadata = new Map(signoffInvalidations.map(event => {
      const metadata = event.metadata as Record<string, unknown>;
      return [metadata.referencePeriod, metadata];
    }));
    expect(invalidationMetadata.get(period.key)).toMatchObject({
      reason: 'patient_archived', source: 'patient_archive', provenance: 'patient_archived',
      priorEvidenceVersion: 'rpm-evidence-completeness-v3', priorEvidenceHash: 'a'.repeat(64),
      referencePeriod: period.key, periodTimeZone: 'UTC',
      periodStart: period.start.toISOString(), periodEndExclusive: period.end.toISOString(),
      evidenceAsOf: archivedAt.toISOString(),
    });
    expect(invalidationMetadata.get(futurePeriod.key)).toMatchObject({
      reason: 'patient_archived', source: 'patient_archive', provenance: 'patient_archived',
      priorEvidenceVersion: 'rpm-evidence-completeness-v3', priorEvidenceHash: 'c'.repeat(64),
      referencePeriod: futurePeriod.key, periodTimeZone: 'UTC',
      periodStart: futurePeriod.start.toISOString(), periodEndExclusive: futurePeriod.end.toISOString(),
      evidenceAsOf: futurePeriod.start.toISOString(),
    });
    expect((await app.inject({ method: 'GET', url: '/v1/connected-care/enrollments', headers: admin })).json()).toEqual([]);
    expect((await app.inject({ method: 'GET', url: '/v1/connected-care/rpm-readiness', headers: admin })).json()).toEqual([]);
    await expect(countProviderReviewedRpmEvidencePatients(t.id, new Date())).resolves.toBe(0);

    // Re-introduce a pre-fix dirty row to prove aggregate isolation does not
    // depend solely on the new archive cleanup having run.
    await db.patientDeviceEnrollment.update({ where: { id: enrollment.id }, data: { status: 'active', endedAt: null } });
    expect((await app.inject({ method: 'GET', url: '/v1/connected-care/enrollments', headers: admin })).json()).toEqual([]);
    expect((await app.inject({ method: 'GET', url: '/v1/connected-care/rpm-readiness', headers: admin })).json()).toEqual([]);
    await expect(countProviderReviewedRpmEvidencePatients(t.id, new Date())).resolves.toBe(0);
  });

  it('rolls back patient archive, RPM termination, and signoff clearing when immutable invalidation audit persistence fails', async () => {
    const t = await makeTenant('enterprise');
    const admin = auth(tok(t.id, t.adminUserId));
    const enrollment = await db.patientDeviceEnrollment.create({ data: {
      tenantId: t.id, patientId: t.patientId, branchId: t.branchId,
      providerKey: 'withings', programType: 'rpm', status: 'active',
    } });
    const period = rpmPeriodBounds(new Date());
    const readiness = await db.rPMBillingReadiness.create({ data: {
      tenantId: t.id, patientId: t.patientId, periodStart: period.start, periodEnd: period.end,
      status: 'READY', providerSignoffUserId: t.providerUserId, providerSignoffAt: new Date(),
      providerSignoffEvidenceVersion: 'rpm-evidence-completeness-v3', providerSignoffEvidenceHash: 'd'.repeat(64),
    } });
    const suffix = randomUUID().replaceAll('-', '');
    const functionName = `test_fail_rpm_archive_audit_${suffix}`;
    const triggerName = `${functionName}_trigger`;
    await db.$executeRawUnsafe(`
      CREATE FUNCTION public."${functionName}"() RETURNS trigger LANGUAGE plpgsql AS $fn$
      BEGIN
        IF NEW.action = 'rpm.provider_signoff_invalidated' AND NEW."tenantId" = '${t.id}'::uuid THEN
          RAISE EXCEPTION 'injected RPM archive invalidation audit failure';
        END IF;
        RETURN NEW;
      END $fn$
    `);
    await db.$executeRawUnsafe(`CREATE TRIGGER "${triggerName}" BEFORE INSERT ON public."AuditEvent" FOR EACH ROW EXECUTE FUNCTION public."${functionName}"()`);
    try {
      const archived = await app.inject({ method: 'DELETE', url: `/v1/patients/${t.patientId}`, headers: admin });
      expect(archived.statusCode).toBe(500);
    } finally {
      await db.$executeRawUnsafe(`DROP TRIGGER IF EXISTS "${triggerName}" ON public."AuditEvent"`);
      await db.$executeRawUnsafe(`DROP FUNCTION IF EXISTS public."${functionName}"()`);
    }
    expect(await db.patient.findUniqueOrThrow({ where: { id: t.patientId } })).toMatchObject({ deletedAt: null });
    expect(await db.patientDeviceEnrollment.findUniqueOrThrow({ where: { id: enrollment.id } })).toMatchObject({ status: 'active', endedAt: null });
    expect(await db.rPMBillingReadiness.findUniqueOrThrow({ where: { id: readiness.id } })).toMatchObject({
      status: 'READY', providerSignoffAt: readiness.providerSignoffAt,
      providerSignoffEvidenceVersion: 'rpm-evidence-completeness-v3', providerSignoffEvidenceHash: 'd'.repeat(64),
    });
    expect(await db.auditEvent.count({ where: { tenantId: t.id, action: 'rpm.provider_signoff_invalidated', resourceId: t.patientId } })).toBe(0);
    expect(await db.auditEvent.count({ where: { tenantId: t.id, action: 'patient.deleted', resourceId: t.patientId } })).toBe(0);
  });

  it('keeps readiness and count aggregates available while an archived-patient race leaves a dirty active enrollment', async () => {
    const t = await makeTenant('enterprise');
    const admin = auth(tok(t.id, t.adminUserId));
    await db.patientDeviceEnrollment.create({ data: { tenantId: t.id, patientId: t.patientId, branchId: t.branchId, providerKey: 'withings', programType: 'rpm', status: 'active' } });

    let releaseArchive!: () => void;
    let archiveLocked!: () => void;
    const release = new Promise<void>(resolve => { releaseArchive = resolve; });
    const locked = new Promise<void>(resolve => { archiveLocked = resolve; });
    const archive = inTenant(t, () => db.$transaction(async tx => {
      const patient = await lockActivePatient(tx, { tenantId: t.id, patientId: t.patientId, branchId: t.branchId });
      if (!patient) throw new Error('aggregate archive race fixture is inactive');
      archiveLocked();
      await release;
      await tx.patient.update({ where: { id: t.patientId }, data: { deletedAt: new Date() } });
    }));
    await locked;
    const readiness = app.inject({ method: 'GET', url: '/v1/connected-care/rpm-readiness', headers: admin });
    const count = countProviderReviewedRpmEvidencePatients(t.id, new Date());
    await new Promise(resolve => setTimeout(resolve, 40));
    releaseArchive();
    await archive;

    const readinessResponse = await readiness;
    expect(readinessResponse.statusCode).toBe(200);
    expect(readinessResponse.json()).toEqual([]);
    await expect(count).resolves.toBe(0);
    expect(await db.patientDeviceEnrollment.count({ where: { tenantId: t.id, patientId: t.patientId, status: 'active' } })).toBe(1);
  });

  it('returns an explicit busy failure instead of silently undercounting a still-active locked patient', async () => {
    const t = await makeTenant('enterprise');
    const admin = auth(tok(t.id, t.adminUserId));
    await db.patientDeviceEnrollment.create({ data: {
      tenantId: t.id, patientId: t.patientId, branchId: t.branchId,
      providerKey: 'withings', programType: 'rpm', status: 'active',
    } });

    let releaseLock!: () => void;
    let lockHeld!: () => void;
    const release = new Promise<void>(resolve => { releaseLock = resolve; });
    const held = new Promise<void>(resolve => { lockHeld = resolve; });
    const holder = inTenant(t, () => db.$transaction(async tx => {
      const patient = await lockActivePatient(tx, { tenantId: t.id, patientId: t.patientId, branchId: t.branchId });
      if (!patient) throw new Error('busy aggregate fixture patient is inactive');
      lockHeld();
      await release;
    }));
    await held;

    let readinessResponse: Awaited<ReturnType<typeof app.inject>>;
    let countError: unknown;
    try {
      const readiness = app.inject({ method: 'GET', url: '/v1/connected-care/rpm-readiness', headers: admin });
      const count = inTenant(t, () => countProviderReviewedRpmEvidencePatients(t.id, new Date()))
        .then(() => null, error => error);
      [readinessResponse, countError] = await Promise.all([readiness, count]);
    } finally {
      releaseLock();
      await holder;
    }

    expect(readinessResponse.statusCode).toBe(409);
    expect(readinessResponse.json().message).toMatch(/patient record is busy/i);
    expect(countError).toMatchObject({ statusCode: 409, code: 'patient_mutation_busy' });
    expect(await db.patient.findUniqueOrThrow({ where: { id: t.patientId } })).toMatchObject({ deletedAt: null });
    expect(await db.patientDeviceEnrollment.count({ where: { tenantId: t.id, patientId: t.patientId, status: 'active' } })).toBe(1);
  });

  it('validates enrolled devices and prevents ambiguous provider patient references', async () => {
    const t = await makeTenant('enterprise');
    const admin = auth(tok(t.id, t.adminUserId));
    const otherPatient = await db.patient.create({ data: { tenantId: t.id, branchId: t.branchId, firstName: 'Other', lastName: 'Patient', lifecycleStage: 'NEW' } });
    const foreign = await makeTenant('enterprise');
    const foreignDevice = await db.device.create({ data: { tenantId: foreign.id, branchId: foreign.branchId, name: 'foreign', deviceType: 'wearable_gateway', active: true } });
    const badDevice = await app.inject({ method: 'POST', url: '/v1/connected-care/enrollments', headers: admin, payload: { patientId: t.patientId, providerKey: 'withings', deviceId: foreignDevice.id } });
    expect(badDevice.statusCode).toBe(400);
    const first = await app.inject({ method: 'POST', url: '/v1/connected-care/enrollments', headers: admin, payload: { patientId: t.patientId, providerKey: 'withings', externalRef: 'provider-patient-1' } });
    expect(first.statusCode).toBe(201);
    const collision = await app.inject({ method: 'POST', url: '/v1/connected-care/enrollments', headers: admin, payload: { patientId: otherPatient.id, providerKey: 'withings', externalRef: 'provider-patient-1' } });
    expect(collision.statusCode).toBe(409);
  });

  it('records immutable consent versions and revocation prevents readiness consent from remaining met', async () => {
    const t = await makeTenant('enterprise');
    const admin = auth(tok(t.id, t.adminUserId));
    await app.inject({ method: 'POST', url: '/v1/connected-care/enrollments', headers: admin, payload: { patientId: t.patientId, providerKey: 'manual' } });
    const missingCaptureMethod = await app.inject({ method: 'POST', url: '/v1/connected-care/consent', headers: admin, payload: rpmConsentPayload(t.patientId, true) });
    expect(missingCaptureMethod.statusCode).toBe(400);
    expect(await db.patientConsent.count({ where: { tenantId: t.id, patientId: t.patientId } })).toBe(0);
    const granted = await app.inject({ method: 'POST', url: '/v1/connected-care/consent', headers: admin, payload: rpmConsentPayload(t.patientId, true, 'written') });
    const revoked = await app.inject({ method: 'POST', url: '/v1/connected-care/consent', headers: admin, payload: rpmConsentPayload(t.patientId, false, 'written') });
    expect(granted.statusCode).toBe(201);
    expect(revoked.statusCode).toBe(201);
    expect(granted.json().evidenceVersion).not.toBe(revoked.json().evidenceVersion);
    const versions = await db.auditEvent.findMany({ where: { tenantId: t.id, action: 'connectedcare.consent.version_created', resourceId: t.patientId }, orderBy: { occurredAt: 'asc' } });
    expect(versions).toHaveLength(2);
    expect(versions.map(v => (v.metadata as { granted: boolean }).granted)).toEqual([true, false]);
    expect(versions[1]!.occurredAt.getTime()).toBeGreaterThan(versions[0]!.occurredAt.getTime());
    const enrollment = (await app.inject({ method: 'GET', url: '/v1/connected-care/enrollments', headers: admin })).json()[0];
    expect(enrollment.rpmConsent).toMatchObject({ granted: false, verifiedEvidence: true });
    const readiness = (await app.inject({ method: 'GET', url: '/v1/connected-care/rpm-readiness', headers: admin })).json() as Array<{ requirements: Array<{ key: string; met: boolean }> }>;
    expect(readiness[0]?.requirements.find(r => r.key === 'consent')?.met).toBe(false);
  });

  it('serializes concurrent same-instant RPM consent decisions into a strict evidence chronology', async () => {
    const t = await makeTenant('enterprise');
    const admin = auth(tok(t.id, t.adminUserId));
    await app.inject({ method: 'POST', url: '/v1/connected-care/enrollments', headers: admin, payload: { patientId: t.patientId, providerKey: 'manual' } });
    const responses = await Promise.all([
      app.inject({ method: 'POST', url: '/v1/connected-care/consent', headers: admin, payload: rpmConsentPayload(t.patientId, true, 'written') }),
      app.inject({ method: 'POST', url: '/v1/connected-care/consent', headers: admin, payload: rpmConsentPayload(t.patientId, false, 'written') }),
    ]);
    expect(responses.map(response => response.statusCode)).toEqual([201, 201]);
    const versions = await db.auditEvent.findMany({
      where: { tenantId: t.id, action: 'connectedcare.consent.version_created', resourceId: t.patientId },
      orderBy: { occurredAt: 'asc' },
    });
    expect(versions).toHaveLength(2);
    expect(versions[1]!.occurredAt.getTime()).toBeGreaterThan(versions[0]!.occurredAt.getTime());
    const latestGranted = (versions[1]!.metadata as { granted: boolean }).granted;
    expect((await db.patientConsent.findUniqueOrThrow({
      where: { tenantId_patientId_consentType: { tenantId: t.id, patientId: t.patientId, consentType: 'rpm' } },
    })).granted).toBe(latestGranted);
    const enrollment = (await app.inject({ method: 'GET', url: '/v1/connected-care/enrollments', headers: admin })).json()[0];
    expect(enrollment.rpmConsent).toMatchObject({ granted: latestGranted, verifiedEvidence: true });
    const readiness = (await app.inject({ method: 'GET', url: '/v1/connected-care/rpm-readiness', headers: admin })).json()[0];
    expect(readiness.requirements.find((requirement: { key: string }) => requirement.key === 'consent').met).toBe(latestGranted);
  });

  it('quarantines legacy consent rows until the canonical disclosure is attested', async () => {
    const t = await makeTenant('enterprise');
    const admin = auth(tok(t.id, t.adminUserId));
    await app.inject({ method: 'POST', url: '/v1/connected-care/enrollments', headers: admin, payload: { patientId: t.patientId, providerKey: 'manual' } });
    await db.patientConsent.create({ data: { tenantId: t.id, patientId: t.patientId, consentType: 'rpm', granted: true, method: 'written', grantedAt: new Date() } });
    const legacy = (await app.inject({ method: 'GET', url: '/v1/connected-care/rpm-readiness', headers: admin })).json()[0];
    expect(legacy.requirements.find((requirement: { key: string }) => requirement.key === 'consent').met).toBe(false);

    const canonical = await app.inject({ method: 'POST', url: '/v1/connected-care/consent', headers: admin, payload: rpmConsentPayload(t.patientId, true, 'written') });
    expect(canonical.statusCode).toBe(201);
    const verified = (await app.inject({ method: 'GET', url: '/v1/connected-care/rpm-readiness', headers: admin })).json()[0];
    expect(verified.requirements.find((requirement: { key: string }) => requirement.key === 'consent').met).toBe(true);
    const evidenceEvent = await db.auditEvent.findFirstOrThrow({ where: { tenantId: t.id, action: 'connectedcare.consent.version_created', resourceId: t.patientId }, orderBy: { occurredAt: 'desc' } });
    expect(evidenceEvent.metadata).toMatchObject({
      templateId: RPM_CONSENT_TEMPLATE.id, templateVersion: RPM_CONSENT_TEMPLATE.version,
      disclosureSnapshot: RPM_CONSENT_TEMPLATE.disclosure, purpose: RPM_CONSENT_TEMPLATE.purpose,
      jurisdiction: RPM_CONSENT_TEMPLATE.jurisdiction, attestationAccepted: true,
      referencePeriod: '2026-07', periodTimeZone: 'UTC',
    });
  });

  it('keeps RPM consent verification bound to the latest RPM event when another consent type is newer', async () => {
    const t = await makeTenant('enterprise');
    const admin = auth(tok(t.id, t.adminUserId));
    await app.inject({ method: 'POST', url: '/v1/connected-care/enrollments', headers: admin, payload: { patientId: t.patientId, providerKey: 'withings' } });
    expect((await app.inject({ method: 'POST', url: '/v1/connected-care/consent', headers: admin, payload: rpmConsentPayload(t.patientId, true, 'written') })).statusCode).toBe(201);
    expect((await app.inject({ method: 'POST', url: '/v1/connected-care/consent', headers: admin, payload: { patientId: t.patientId, consentType: 'communication', granted: true, method: 'written' } })).statusCode).toBe(201);

    const enrollment = (await app.inject({ method: 'GET', url: '/v1/connected-care/enrollments', headers: admin })).json()[0];
    expect(enrollment.rpmConsent).toMatchObject({ granted: true, verifiedEvidence: true });
  });

  it('reports provider configuration checks without claiming external connectivity', async () => {
    const t = await makeTenant('enterprise');
    const admin = auth(tok(t.id, t.adminUserId));
    const manual = await app.inject({ method: 'POST', url: '/v1/devices/providers/manual/health-check', headers: admin });
    expect(manual.statusCode).toBe(200);
    expect(manual.json()).toMatchObject({ lastHealthStatus: 'local_workflow_available' });
    expect(manual.json().healthMessage).toContain('does not verify an external device connection');

    const setup = await app.inject({ method: 'POST', url: '/v1/devices/providers/withings/configure', headers: admin, payload: { mode: 'sandbox', config: { clientId: 'synthetic-client', clientSecret: 'synthetic-secret', webhookSecret: `whsec-${randomUUID()}-rotation-ready-42` } } });
    expect(setup.json()).toMatchObject({ webhookConfigured: true });
    const configured = await app.inject({ method: 'POST', url: '/v1/devices/providers/withings/health-check', headers: admin });
    expect(configured.statusCode).toBe(200);
    expect(configured.json()).toMatchObject({ lastHealthStatus: 'configuration_present' });
    expect(configured.json().healthMessage).toContain('did not contact the external provider');
  });

  it('requires a strong dedicated webhook secret and rejects the old secret immediately after rotation', async () => {
    const t = await makeTenant('enterprise');
    const admin = auth(tok(t.id, t.adminUserId));
    const configureUrl = '/v1/devices/providers/withings/configure';
    const weak = await app.inject({ method: 'POST', url: configureUrl, headers: admin, payload: { mode: 'sandbox', config: { clientId: 'client', clientSecret: 'api-secret', webhookSecret: 'synthetic-webhook-secret' } } });
    expect(weak.statusCode).toBe(400);

    // API credentials are never accepted as webhook-verification material.
    const apiKeyOnly = `api-${randomUUID()}-42`;
    await db.deviceProvider.upsert({
      where: { tenantId_providerKey: { tenantId: t.id, providerKey: 'withings' } },
      create: { tenantId: t.id, providerKey: 'withings', displayName: 'Withings', category: 'DIRECT_API', mode: 'sandbox', status: 'SANDBOX', encryptedConfig: encryptSecret(JSON.stringify({ apiKey: apiKeyOnly })), webhookConfigured: false },
      update: { encryptedConfig: encryptSecret(JSON.stringify({ apiKey: apiKeyOnly })), webhookConfigured: false },
    });
    await app.inject({ method: 'POST', url: '/v1/connected-care/enrollments', headers: admin, payload: { patientId: t.patientId, providerKey: 'withings', externalRef: 'ROTATION-1' } });
    const firstPayload = { readings: [{ externalId: randomUUID(), patientExternalRef: 'ROTATION-1', readingType: 'glucose', value: '120', numericValue: 120, unit: 'mg/dL', capturedAt: '2026-07-20T10:00:00.000Z' }] };
    const apiSigned = signWebhook(apiKeyOnly, firstPayload);
    expect((await app.inject({ method: 'POST', url: `/v1/connected-care/${t.id}/providers/withings/webhook`, headers: { 'content-type': 'application/json', 'x-cc-signature': apiSigned.sig }, payload: apiSigned.raw })).statusCode).toBe(401);

    const oldSecret = `whsec-${randomUUID()}-old-42`;
    const newSecret = `whsec-${randomUUID()}-new-73`;
    const config = (webhookSecret: string) => ({ mode: 'sandbox', config: { clientId: 'client', clientSecret: 'api-secret', webhookSecret } });
    expect((await app.inject({ method: 'POST', url: configureUrl, headers: admin, payload: config(oldSecret) })).statusCode).toBe(200);
    const oldSigned = signWebhook(oldSecret, firstPayload);
    expect((await app.inject({ method: 'POST', url: `/v1/connected-care/${t.id}/providers/withings/webhook`, headers: { 'content-type': 'application/json', 'x-cc-signature': oldSigned.sig }, payload: oldSigned.raw })).statusCode).toBe(200);

    expect((await app.inject({ method: 'POST', url: configureUrl, headers: admin, payload: config(newSecret) })).statusCode).toBe(200);
    const secondPayload = { readings: [{ externalId: randomUUID(), patientExternalRef: 'ROTATION-1', readingType: 'glucose', value: '121', numericValue: 121, unit: 'mg/dL', capturedAt: '2026-07-20T10:05:00.000Z' }] };
    const rejectedOld = signWebhook(oldSecret, secondPayload);
    expect((await app.inject({ method: 'POST', url: `/v1/connected-care/${t.id}/providers/withings/webhook`, headers: { 'content-type': 'application/json', 'x-cc-signature': rejectedOld.sig }, payload: rejectedOld.raw })).statusCode).toBe(401);
    const acceptedNew = signWebhook(newSecret, secondPayload);
    const accepted = await app.inject({ method: 'POST', url: `/v1/connected-care/${t.id}/providers/withings/webhook`, headers: { 'content-type': 'application/json', 'x-cc-signature': acceptedNew.sig }, payload: acceptedNew.raw });
    expect(accepted.statusCode).toBe(200);
    expect(accepted.json().ingested).toBe(1);
  });

  it('serializes patient evidence across adjacent UTC periods with the global lock acquired first', async () => {
    const t = await makeTenant('enterprise');
    const july = rpmPeriodBounds(new Date('2026-07-31T23:59:59.000Z'));
    const august = rpmPeriodBounds(new Date('2026-08-01T00:00:01.000Z'));
    await inTenant(t, async () => {
      let releaseFirst!: () => void;
      let firstAcquired!: () => void;
      const released = new Promise<void>(resolve => { releaseFirst = resolve; });
      const acquired = new Promise<void>(resolve => { firstAcquired = resolve; });
      const first = db.$transaction(async tx => {
        await lockRpmEvidence(tx, t.id, t.patientId, july.start);
        firstAcquired();
        await released;
      });
      await acquired;
      try {
        await expect(db.$transaction(async tx => {
          await lockRpmEvidence(tx, t.id, t.patientId, august.start, undefined, 100);
        })).rejects.toThrow();
      } finally {
        releaseFirst();
      }
      await first;
      await expect(db.$transaction(tx => lockRpmEvidence(tx, t.id, t.patientId, august.start))).resolves.toBeUndefined();
    });
  });

  it('makes RPM review evidence idempotent and rejects duplicate-source or overlapping time inflation', async () => {
    const t = await makeTenant('enterprise');
    const admin = auth(tok(t.id, t.adminUserId));
    await app.inject({ method: 'POST', url: '/v1/connected-care/enrollments', headers: admin, payload: { patientId: t.patientId, providerKey: 'manual' } });
    const endedAt = new Date();
    const startedAt = new Date(endedAt.getTime() - 10 * 60_000);
    const payload = { reviewEventId: randomUUID(), sourceRef: `ehr-${randomUUID()}`, provenance: 'EHR_TIMER', startedAt, endedAt, communicationFlag: true };
    const concurrent = await Promise.all([
      app.inject({ method: 'PATCH', url: `/v1/connected-care/rpm-readiness/${t.patientId}/review`, headers: admin, payload }),
      app.inject({ method: 'PATCH', url: `/v1/connected-care/rpm-readiness/${t.patientId}/review`, headers: admin, payload }),
    ]);
    expect(concurrent.map(response => response.statusCode)).toEqual([200, 200]);
    expect(concurrent.map(response => response.json().recorded).sort()).toEqual([false, true]);
    expect(concurrent.map(response => response.json().reviewMinutes).sort((a, b) => a - b)).toEqual([0, 10]);
    expect((await db.rPMBillingReadiness.findFirstOrThrow({ where: { tenantId: t.id, patientId: t.patientId } })).reviewMinutes).toBe(10);
    const reviewAudit = await db.auditEvent.findFirstOrThrow({ where: { tenantId: t.id, action: 'connectedcare.rpm.review_evidence_recorded', resourceId: payload.reviewEventId } });
    expect(reviewAudit.metadata).toMatchObject({
      source: 'authenticated_clinical_session', provenance: 'EHR_TIMER',
      referencePeriod: '2026-07', periodTimeZone: 'UTC',
      periodStart: '2026-07-01T00:00:00.000Z', periodEndExclusive: '2026-08-01T00:00:00.000Z',
      evidenceAsOf: RPM_TEST_REFERENCE_TIME.toISOString(),
    });

    const duplicateSource = await app.inject({ method: 'PATCH', url: `/v1/connected-care/rpm-readiness/${t.patientId}/review`, headers: admin, payload: { ...payload, reviewEventId: randomUUID(), startedAt: new Date(startedAt.getTime() - 20 * 60_000), endedAt: new Date(startedAt.getTime() - 10 * 60_000) } });
    expect(duplicateSource.statusCode).toBe(409);
    const overlap = await app.inject({ method: 'PATCH', url: `/v1/connected-care/rpm-readiness/${t.patientId}/review`, headers: admin, payload: { ...payload, reviewEventId: randomUUID(), sourceRef: `ehr-${randomUUID()}`, startedAt: new Date(startedAt.getTime() + 60_000), endedAt: new Date(endedAt.getTime() + 60_000) } });
    expect(overlap.statusCode).toBe(409);
    expect((await db.rPMBillingReadiness.findFirstOrThrow({ where: { tenantId: t.id, patientId: t.patientId } })).reviewMinutes).toBe(10);
  });

  it('requires an active provider profile in the patient branch for provider signoff', async () => {
    const t = await makeTenant('enterprise');
    const admin = auth(tok(t.id, t.adminUserId));
    await app.inject({ method: 'POST', url: '/v1/connected-care/enrollments', headers: admin, payload: { patientId: t.patientId, providerKey: 'manual' } });
    expect((await app.inject({ method: 'POST', url: `/v1/connected-care/rpm-readiness/${t.patientId}/signoff`, headers: admin })).statusCode).toBe(403);

    const noProfile = await db.user.create({ data: { tenantId: t.id, branchId: t.branchId, role: 'PROVIDER', active: true, email: `np-${randomUUID()}@it.test`, displayName: 'No profile' } });
    expect((await app.inject({ method: 'POST', url: `/v1/connected-care/rpm-readiness/${t.patientId}/signoff`, headers: auth(tok(t.id, noProfile.id)) })).statusCode).toBe(403);
    const otherBranch = await db.branch.create({ data: { tenantId: t.id, name: 'provider-other', location: 'z' } });
    const wrongBranchUser = await db.user.create({ data: { tenantId: t.id, branchId: otherBranch.id, role: 'PROVIDER', active: true, email: `wb-${randomUUID()}@it.test`, displayName: 'Wrong branch provider' } });
    await db.providerProfile.create({ data: { tenantId: t.id, branchId: otherBranch.id, userId: wrongBranchUser.id, specialty: 'Primary Care' } });
    expect((await app.inject({ method: 'POST', url: `/v1/connected-care/rpm-readiness/${t.patientId}/signoff`, headers: auth(tok(t.id, wrongBranchUser.id)) })).statusCode).toBe(403);
    // The correctly scoped provider passes identity/profile authorization and
    // reaches the independent evidence-completeness gate.
    const signed = await signoffRpm(t.patientId, auth(tok(t.id, t.providerUserId)));
    expect(signed.statusCode).toBe(409);
    expect(signed.json().message).toContain('complete current evidence');
  });

  it('restricts raw sync payloads to tenant admins and audits the sensitive read', async () => {
    const t = await makeTenant('enterprise');
    const log = await db.deviceProviderSyncLog.create({ data: { tenantId: t.id, providerKind: 'device', providerKey: 'withings', direction: 'inbound', event: 'webhook', status: 'processed', payload: { patientExternalRef: 'sensitive-ref' } } });
    expect((await app.inject({ method: 'GET', url: `/v1/connected-care/sync-logs/${log.id}`, headers: auth(tok(t.id, t.providerUserId)) })).statusCode).toBe(403);
    const allowed = await app.inject({ method: 'GET', url: `/v1/connected-care/sync-logs/${log.id}`, headers: auth(tok(t.id, t.adminUserId)) });
    expect(allowed.statusCode).toBe(200);
    expect(allowed.json().payload).toEqual({ patientExternalRef: 'sensitive-ref' });
    expect(await db.auditEvent.count({ where: { tenantId: t.id, action: 'connectedcare.sync_log.raw_read', resourceId: log.id } })).toBe(1);
  });

  it('rejects implausible and foreign direct-patient webhook readings even with a valid provider signature', async () => {
    const t = await makeTenant('enterprise');
    const foreign = await makeTenant('enterprise');
    const secret = `whsec-${randomUUID()}`;
    await configureDeviceProviderSecret(t.id, 'withings', secret);
    await app.inject({ method: 'POST', url: '/v1/connected-care/enrollments', headers: auth(tok(t.id, t.adminUserId)), payload: { patientId: t.patientId, providerKey: 'withings' } });
    const payload = { readings: [
      { patientId: t.patientId, readingType: 'glucose', value: '120', numericValue: 120, unit: 'mg/dL', capturedAt: '2026-07-20T10:00:00.000Z' },
      { patientId: t.patientId, readingType: 'glucose', value: '5000', numericValue: 5000, unit: 'mg/dL', capturedAt: '2026-07-20T10:01:00.000Z' },
      { patientId: foreign.patientId, readingType: 'glucose', value: '120', numericValue: 120, unit: 'mg/dL', capturedAt: '2026-07-20T10:02:00.000Z' },
    ] };
    const { raw, sig } = signWebhook(secret, payload);
    const response = await app.inject({ method: 'POST', url: `/v1/connected-care/${t.id}/providers/withings/webhook`, headers: { 'content-type': 'application/json', 'x-cc-signature': sig }, payload: raw });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ received: 3, ingested: 0, invalid: 2, rejected: true });
    expect(await db.deviceReading.count({ where: { tenantId: t.id } })).toBe(0);
    const rejected = await db.deviceProviderSyncLog.findFirstOrThrow({ where: { tenantId: t.id, status: 'rejected' }, orderBy: { createdAt: 'desc' } });
    expect(rejected).toMatchObject({ httpStatus: 200, readingsIngested: 0, alertsCreated: 0, signatureValid: true });
    expect(rejected.payload).toMatchObject({ receivedCount: 3, invalidCount: 2, errorCode: 'reading_validation_failed', reconciliationRequired: false });
    expect(JSON.stringify(rejected.payload)).not.toContain(foreign.patientId);
  });
});
