import 'dotenv/config';

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';

// One tenant, two clinics, the same records on each side. A user limited to
// clinic A must neither see nor change what belongs to clinic B.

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
const { recomputeEntitlements } = await import('../lib/entitlements');
const { fixtureDb } = await import('./helpers/fixtureDb');
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- rows are seeded by model name
const db = fixtureDb as any;

let app: FastifyInstance;
const tenantId = randomUUID();
type Side = 'A' | 'B';
const ids: Record<Side, Record<string, string>> = { A: {}, B: {} };
let wideLead: string; // linked to no patient, so no clinic owns it
type Actor = { id: string; role: 'MANAGER' | 'ADMIN' };
let managerA: Actor;
let admin: Actor;

/** Appears in every record clinic B owns, and nowhere else. */
const B_MARK = 'Zulubravo';
const MARK: Record<Side, string> = { A: 'Kiloalpha', B: B_MARK };

async function call(actor: Actor, method: 'GET' | 'POST' | 'PATCH', url: string, payload?: object) {
  const token = app.jwt.sign({ userId: actor.id, tenantId, role: actor.role, type: 'access' });
  const response = await app.inject({ method, url: `/v1${url}`, headers: { authorization: `Bearer ${token}` }, ...(payload ? { payload } : {}) });
  return { status: response.statusCode, text: response.body, json: () => JSON.parse(response.body) };
}

async function seedSide(side: Side) {
  const mine = ids[side];
  const mark = MARK[side];
  const branchId = (await db.branch.create({ data: { tenantId, name: `${mark} clinic`, location: 'town' } })).id;
  mine.branch = branchId;
  const make = async (key: string, model: string, data: object) => {
    const row = await db[model].create({ data: { tenantId, ...data } });
    mine[key] = row.id;
    return row;
  };

  const providerUser = await db.user.create({ data: { tenantId, email: `provider-${side}-${tenantId}@test.invalid`, displayName: `Provider ${side}`, role: 'PROVIDER' } });
  const provider = await make('provider', 'providerProfile', { branchId, userId: providerUser.id, specialty: 'Primary' });
  const longAgo = new Date(Date.now() - 400 * 86_400_000);
  const patient = await make('patient', 'patient', { branchId, firstName: mark, lastName: 'Patient', lifecycleStage: 'NEW', lastVisitAt: longAgo });
  const patientId = patient.id;
  const visit = (key: string, status: string, startsAt: Date) => make(key, 'appointment', {
    branchId, patientId, providerProfileId: provider.id, service: `${mark} visit`, status, channel: 'EMAIL',
    startsAt, endsAt: new Date(startsAt.getTime() + 1_800_000),
  });
  await visit('noShow', 'NO_SHOW', longAgo);
  await visit('completed', 'COMPLETED', longAgo);
  const tomorrow = await visit('tomorrow', 'CONFIRMED', new Date(Date.now() + 36 * 3_600_000));

  await make('lead', 'lead', { patientId, name: `${mark} Lead`, phone: '+15550100000', channel: 'EMAIL', service: 'Visit', stage: 'new', source: 'test', estimatedValue: side === 'A' ? 1000 : 7000 });
  await make('consent', 'consentEvent', { patientId, purpose: 'SMS', granted: true, source: `${mark} consent` });
  await make('legacyConsent', 'communicationConsent', { patientId, channel: 'voice', source: `${mark} legacy consent` });
  await make('leadConsent', 'communicationConsent', { leadId: mine.lead, channel: 'email', status: 'opted_out', source: `${mark} lead consent` });
  await make('suppression', 'campaignSuppression', { patientId, channel: 'sms', reason: `${mark} suppression` });
  await make('leadSuppression', 'campaignSuppression', { leadId: mine.lead, channel: 'email', reason: `${mark} lead suppression` });

  await make('plainCampaign', 'campaign', { branchId, name: `${mark} plain campaign`, goal: 'goal', channels: ['EMAIL'] });
  const campaign = await make('campaign', 'campaign', { branchId, name: `${mark} engine campaign`, goal: 'goal', channels: ['SMS'], campaignType: 'reactivation', requiresApproval: true });
  await make('delivery', 'campaignDelivery', { campaignId: campaign.id, patientId, channel: 'sms', status: 'failed' });

  await make('request', 'appointmentRequest', { branchId, patientId, collectedName: `${mark} request`, status: 'PENDING_REVIEW', source: 'ai_receptionist' });
  await make('deposit', 'depositRequirement', { branchId, patientId, status: 'required', reason: 'deposit', mode: 'mock' });
  await make('failedPayment', 'paymentRequest', { branchId, patientId, status: 'failed', reason: 'deposit', mode: 'mock' });
  await make('expiredPayment', 'paymentRequest', { branchId, patientId, status: 'expired', reason: 'deposit', mode: 'mock' });
  await make('revenueAlert', 'revenueProtectionAlert', { branchId, patientId, sourceType: 'x', severity: 'high', title: 'alert', description: 'alert', status: 'open', recommendedAction: 'x' });
  await make('task', 'staffTask', { branchId, patientId, title: 'task', priority: 'high' });
  await make('priorAuth', 'priorAuthorization', { branchId, patientId, serviceName: 'service', status: 'required' });
  await make('estimate', 'patientResponsibilityEstimate', { branchId, patientId, reason: 'estimate', estimatedPatientResponsibility: 500 });
  await make('eligibility', 'eligibilityVerification', { branchId, patientId, providerMode: 'manual', coverageStatus: 'inactive', coverageActive: false, planName: 'plan', payerName: 'payer', eligibilityMessage: 'no', normalizedResponse: {} });
  await make('draftPacket', 'patientIntakePacket', { patientId, status: 'draft' });
  await make('submittedPacket', 'patientIntakePacket', { patientId, status: 'submitted' });

  const signal = async (key: string, signalType: string, entityType: string, entityId: string) =>
    make(key, 'operationalSignal', { signalType, entityType, entityId, reason: `${mark} ${signalType}`, status: 'open' });
  await signal('denialSignal', 'denial_risk', 'eligibilityVerification', mine.eligibility);
  await signal('consentSignal', 'consent_missing', 'intakePacket', mine.draftPacket);
  await signal('cardSignal', 'insurance_card_missing', 'intakePacket', mine.submittedPacket);
  await signal('ackSignal', 'estimate_ack_missing', 'patient', patientId);
  await signal('previsitSignal', 'previsit_risk', 'appointment', tomorrow.id);
  await make('recommendation', 'aIRecommendation', { signalId: mine.denialSignal, title: `${mark} recommendation`, recommendationType: 'x', reason: `${mark} reason`, allowedActionType: 'x' });
}

beforeAll(async () => {
  app = await buildApp();
  await db.tenant.create({ data: { id: tenantId, name: 'Clinic isolation', slug: `clinic-isolation-${tenantId.slice(0, 8)}` } });
  const plan = await db.subscriptionPlan.findUniqueOrThrow({ where: { key: 'enterprise' } });
  await db.tenantSubscription.create({ data: { tenantId, planId: plan.id, status: 'ACTIVE', startedAt: new Date() } });
  await recomputeEntitlements(tenantId, db);
  await seedSide('A');
  await seedSide('B');
  wideLead = (await db.lead.create({ data: { tenantId, name: 'Walkin Lead', channel: 'EMAIL', service: 'Visit', stage: 'new', source: 'test' } })).id;
  const user = async (role: Actor['role'], branchId: string | null) => ({
    id: (await db.user.create({ data: { tenantId, email: `${role}-${tenantId}@test.invalid`, displayName: role, role, branchId } })).id,
    role,
  });
  managerA = await user('MANAGER', ids.A.branch);
  admin = await user('ADMIN', null);
});

afterAll(async () => { await app.close(); });

/** The list is readable, holds clinic A's records, and nothing of clinic B's. */
async function expectOnlyA(url: string, expected: string) {
  const res = await call(managerA, 'GET', url);
  expect(res.status, res.text).toBe(200);
  expect(res.text).toContain(expected);
  expect(res.text).not.toContain(B_MARK);
  for (const id of Object.values(ids.B)) expect(res.text).not.toContain(id);
  const whole = await call(admin, 'GET', url);
  expect(whole.text, 'a tenant-wide user still sees both clinics').toContain(B_MARK);
}

describe('leads', () => {
  it('lists own-clinic and unassigned leads only', async () => {
    await expectOnlyA('/leads', ids.A.lead);
    expect((await call(managerA, 'GET', '/leads')).text).toContain(wideLead);
  });

  it('cannot change or message another clinic\'s lead', async () => {
    expect((await call(managerA, 'PATCH', `/leads/${ids.B.lead}`, { stage: 'contacted' })).status).toBe(404);
    expect((await call(managerA, 'POST', `/crm/leads/${ids.B.lead}/send`, { cta: 'send_follow_up' })).status).toBe(404);
    expect((await db.lead.findUnique({ where: { id: ids.B.lead } })).stage).toBe('new');
    expect((await call(managerA, 'PATCH', `/leads/${ids.A.lead}`, { stage: 'contacted' })).status).toBe(200);
  });
});

describe('consent and opt-outs', () => {
  it('lists only own-clinic consent', async () => {
    await expectOnlyA('/crm/consent', `${MARK.A} consent`);
  });

  it('lists only own-clinic suppressions', async () => {
    await expectOnlyA('/crm/suppressions', ids.A.suppression);
  });

  it('cannot record consent or a suppression for another clinic\'s patient or lead', async () => {
    const count = async () => [
      await db.consentEvent.count({ where: { tenantId } }),
      await db.communicationConsent.count({ where: { tenantId } }),
      await db.campaignSuppression.count({ where: { tenantId } }),
      await db.receptionistVoiceConsentEvent.count({ where: { tenantId } }),
    ];
    const before = await count();
    const voice = {
      channel: 'voice', status: 'opted_out', purpose: 'appointment_reminder', policyVersion: 'v1',
      disclosureTextHash: 'a'.repeat(64), evidenceReference: 'ref-1', captureMethod: 'verbal_recorded',
      evidenceSource: 'recorded_call', jurisdiction: 'US',
    };
    for (const identity of [{ patientId: ids.B.patient }, { leadId: ids.B.lead }]) {
      expect((await call(managerA, 'POST', '/crm/consent', { ...identity, channel: 'sms', status: 'opted_out' })).status).toBe(404);
      expect((await call(managerA, 'POST', '/crm/suppressions', { ...identity, channel: 'sms', reason: 'asked' })).status).toBe(400);
    }
    const attested = await call(managerA, 'POST', '/crm/consent', { ...voice, patientId: ids.B.patient });
    expect([400, 404]).toContain(attested.status);
    expect(await count()).toEqual(before);
    expect((await call(managerA, 'POST', '/crm/suppressions', { patientId: ids.A.patient, channel: 'sms', reason: 'asked' })).status).toBe(201);
    expect((await call(managerA, 'POST', '/crm/suppressions', { leadId: wideLead, channel: 'sms', reason: 'asked' })).status).toBe(201);
  });
});

describe('campaigns', () => {
  it('lists only own-clinic campaigns', async () => {
    await expectOnlyA('/campaigns', ids.A.plainCampaign);
  });

  it('cannot rename another clinic\'s campaign', async () => {
    expect((await call(managerA, 'PATCH', `/campaigns/${ids.B.plainCampaign}`, { name: 'Renamed' })).status).toBe(404);
    expect((await db.campaign.findUnique({ where: { id: ids.B.plainCampaign } })).name).toContain(B_MARK);
    expect((await call(managerA, 'PATCH', `/campaigns/${ids.A.plainCampaign}`, { goal: 'new goal' })).status).toBe(200);
  });

  it('creates a campaign inside the caller\'s own clinic', async () => {
    const res = await call(managerA, 'POST', '/campaigns', { name: 'Mine', goal: 'goal', channels: ['EMAIL'] });
    expect(res.status, res.text).toBe(201);
    expect(res.json().branchId).toBe(ids.A.branch);
  });
});

describe('summary totals', () => {
  const COUNTS = [
    'appointmentRequestsPending', 'receptionistHandoffPending', 'unpaidDeposits', 'failedPayments', 'expiredPayments',
    'revenueAlertsOpen', 'openTasks', 'openSignals', 'insuranceGaps', 'priorAuthAttention', 'highResponsibilityEstimates',
    'ineligibleVerifications', 'inactivePatients', 'noShowRecoveryCandidates', 'reviewRequestOpportunities',
    'campaignDeliveryFailures', 'pendingCampaignApprovals', 'intakePacketsPending', 'intakePacketsNeedingReview',
    'appointmentsTomorrowMissingIntake', 'intakeConsentMissing', 'intakeInsuranceCardReview',
    'intakeEstimateAckMissing', 'intakeHighRiskGaps',
  ];

  it('the briefing counts one clinic for a limited user and both for a tenant-wide one', async () => {
    const limited = (await call(managerA, 'GET', '/briefing')).json().summary;
    const whole = (await call(admin, 'GET', '/briefing')).json().summary;
    const perClinic = Object.fromEntries(COUNTS.map(key => [key, [limited[key], whole[key]]]));
    for (const [key, [mine, both]] of Object.entries(perClinic)) {
      expect({ key, both }).toEqual({ key, both: mine * 2 });
      expect(mine, key).toBeGreaterThan(0);
    }
  });

  it('the consent summary counts only the caller\'s patients', async () => {
    const limited = (await call(managerA, 'GET', '/compliance/consent-summary')).json();
    const sms = limited.channels.find((row: { purpose: string }) => row.purpose === 'SMS');
    expect(limited.totalPatients).toBe(1);
    expect(sms).toMatchObject({ opted: 1, total: 1 });
    expect((await call(admin, 'GET', '/compliance/consent-summary')).json().totalPatients).toBe(2);
  });
});

describe('signals and recommendations', () => {
  it('lists only own-clinic ones, including in the briefing', async () => {
    await expectOnlyA('/signals', ids.A.denialSignal);
    await expectOnlyA('/recommendations', ids.A.recommendation);
    await expectOnlyA('/briefing', ids.A.recommendation);
  });

  it('cannot triage another clinic\'s signal or recommendation', async () => {
    expect((await call(managerA, 'PATCH', `/signals/${ids.B.cardSignal}`, { status: 'resolved' })).status).toBe(404);
    expect((await call(managerA, 'PATCH', `/recommendations/${ids.B.recommendation}`, { status: 'dismissed' })).status).toBe(404);
    expect((await db.operationalSignal.findUnique({ where: { id: ids.B.cardSignal } })).status).toBe('open');
    expect((await call(managerA, 'PATCH', `/recommendations/${ids.A.recommendation}`, { status: 'accepted' })).status).toBe(200);
  });
});

describe('growth, dashboard, automation rules and devices', () => {
  it('growth leads and metrics cover the caller\'s clinic and unassigned leads', async () => {
    await expectOnlyA('/growth/leads', ids.A.lead);
    expect((await call(managerA, 'GET', '/growth/leads')).text).toContain(wideLead);
    const limited = (await call(managerA, 'GET', '/growth/metrics')).json();
    expect(limited.basis.leadCount).toBe(2);
    expect(limited.scope.leads).toBe('assigned_branch');
    expect((await call(admin, 'GET', '/growth/metrics')).json().basis.leadCount).toBe(3);
  });

  it('the dashboard opportunity total leaves out another clinic\'s leads', async () => {
    const limited = (await call(managerA, 'GET', '/dashboard/summary')).json().activeOpportunities;
    const whole = (await call(admin, 'GET', '/dashboard/summary')).json().activeOpportunities;
    expect([limited, whole]).toEqual([1000, 8000]);
  });

  it('automation rules count, name and create tasks for the caller\'s clinic only', async () => {
    const past = new Date(Date.now() - 86_400_000);
    await db.lead.updateMany({ where: { id: { in: [ids.A.lead, ids.B.lead] } }, data: { stage: 'contacted', createdAt: past } });
    const rule = await db.automationRule.create({ data: { tenantId, templateKey: 't', name: 'Hot leads', triggerType: 'hot_lead_not_booked', actionType: 'assign_callback_task', config: {}, enabled: true } });
    const listed = (await call(managerA, 'GET', '/crm/automation-rules')).json()[0];
    expect(listed.matchesNow).toBe(1);
    const run = await call(managerA, 'POST', `/crm/automation-rules/${rule.id}/run`);
    expect(run.status, run.text).toBe(200);
    const tasks = await db.staffTask.findMany({ where: { tenantId, title: { startsWith: 'Callback:' } } });
    expect(tasks.map((task: { title: string; branchId: string }) => [task.title.includes(B_MARK), task.branchId])).toEqual([[false, ids.A.branch]]);
    // The stored count can come from a tenant-wide run, so a limited user is not shown it.
    await call(admin, 'POST', `/crm/automation-rules/${rule.id}/run`);
    expect((await call(managerA, 'GET', '/crm/automation-rules')).json()[0].lastMatchCount).toBeNull();
  });

  it('the devices overview names only the caller\'s clinic', async () => {
    await expectOnlyA('/devices/overview', ids.A.branch);
  });
});

describe('a one-clinic tenant', () => {
  it('keeps records with no clinic visible to its clinic-assigned manager', async () => {
    const solo = randomUUID();
    await db.tenant.create({ data: { id: solo, name: 'One clinic', slug: `one-clinic-${solo.slice(0, 8)}` } });
    const plan = await db.subscriptionPlan.findUniqueOrThrow({ where: { key: 'enterprise' } });
    await db.tenantSubscription.create({ data: { tenantId: solo, planId: plan.id, status: 'ACTIVE', startedAt: new Date() } });
    await recomputeEntitlements(solo, db);
    const branchId = (await db.branch.create({ data: { tenantId: solo, name: 'Only', location: 'town' } })).id;
    const manager = await db.user.create({ data: { tenantId: solo, email: `solo-${solo}@test.invalid`, displayName: 'Solo', role: 'MANAGER', branchId } });
    const campaign = await db.campaign.create({ data: { tenantId: solo, name: 'Clinicless', goal: 'goal', channels: ['EMAIL'] } });
    const signal = await db.operationalSignal.create({ data: { tenantId: solo, signalType: 'x', entityType: 'somethingElse', entityId: 'x', reason: 'r', status: 'open' } });
    const token = app.jwt.sign({ userId: manager.id, tenantId: solo, role: 'MANAGER', type: 'access' });
    const get = async (url: string) => (await app.inject({ method: 'GET', url: `/v1${url}`, headers: { authorization: `Bearer ${token}` } })).body;
    expect(await get('/campaigns')).toContain(campaign.id);
    expect(await get('/signals')).toContain(signal.id);
  });
});
