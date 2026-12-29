import 'dotenv/config';

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';

// One tenant, two branches, the same records on each side. A user limited to
// branch A must neither see nor change anything that belongs to branch B.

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
const { emptyKnowledgeDocument } = await import('../lib/receptionist/knowledge');
const { fixtureDb: db } = await import('./helpers/fixtureDb');

let app: FastifyInstance;
const tenantId = randomUUID();
const soloTenantId = randomUUID();
const ids = {} as Record<string, string>;

type Role = 'OWNER' | 'ADMIN' | 'MANAGER' | 'FRONT_DESK';
type Actor = { id: string; role: Role; tenant: string; branch?: string };
let managerA: Actor;
let frontA: Actor;
let frontB: Actor;
let admin: Actor;
let ownerInA: Actor;
let soloManager: Actor;

const headers = (actor: Actor) => ({
  authorization: `Bearer ${app.jwt.sign({ userId: actor.id, tenantId: actor.tenant, role: actor.role, type: 'access' })}`,
  ...(actor.branch ? { 'x-carecommand-clinic-id': actor.branch } : {}),
});

type Method = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
async function call(actor: Actor, method: Method, url: string, payload?: object) {
  const response = await app.inject({ method, url: `/v1/receptionist${url}`, headers: headers(actor), ...(payload ? { payload } : {}) });
  return { status: response.statusCode, text: response.body, json: () => JSON.parse(response.body) };
}

const BRAVO_PHONE = '+15550002222';
const digits = () => `+1${(BigInt(`0x${randomUUID().replace(/-/g, '').slice(0, 14)}`) % 10_000_000_000n).toString().padStart(10, '0')}`;

/** Everything one branch owns, under keys suffixed with the side name. */
async function seedSide(side: 'A' | 'B', firstName: string, lastName: string, phone: string) {
  const branchId = ids[`branch${side}`]!;
  const providerUser = await db.user.create({ data: { tenantId, email: `provider-${side}-${tenantId}@test.invalid`, displayName: `Provider ${side}`, role: 'PROVIDER' } });
  const provider = await db.providerProfile.create({ data: { tenantId, branchId, userId: providerUser.id, specialty: 'Primary Care' } });
  const clinic = await db.receptionistClinic.create({ data: { tenantId, name: `Clinic ${side}`, phone: digits(), country: 'US', timezone: 'America/New_York', defaultLanguage: 'en-US' } });
  const location = await db.receptionistLocation.create({ data: { tenantId, clinicId: clinic.id, branchId, name: `Line ${side}`, address: `${side} Synthetic Way` } });
  const patient = await db.patient.create({ data: { tenantId, branchId, firstName, lastName, phone, lifecycleStage: 'NEW' } });
  const lead = await db.lead.create({ data: { tenantId, patientId: patient.id, name: `${firstName} Lead`, phone: digits(), channel: 'CALL', service: 'Visit', stage: 'NEW', source: 'test' } });
  const appointment = await db.appointment.create({ data: {
    tenantId, branchId, patientId: patient.id, providerProfileId: provider.id, service: 'Routine visit',
    startsAt: new Date('2030-01-02T15:00:00.000Z'), endsAt: new Date('2030-01-02T15:30:00.000Z'), status: 'CONFIRMED', channel: 'CALL',
  } });
  const callLog = await db.receptionistCallLog.create({ data: {
    tenantId, clinicId: clinic.id, retellCallId: `call-${side}-${tenantId}`, callerName: `${firstName} ${lastName}`, callerPhone: phone,
    patientId: patient.id, transcriptSummary: `${lastName} summary`, direction: 'inbound', outcome: 'ESCALATED',
    recordingUrl: `https://recordings.example.test/${side}`,
  } });
  const request = await db.appointmentRequest.create({ data: { tenantId, branchId, patientId: patient.id, callLogId: callLog.id, collectedName: `${firstName} ${lastName}`, collectedPhone: phone, status: 'PENDING_REVIEW', source: 'ai_receptionist' } });
  // Provider-analysis rows carry no branchId; only the source call places them.
  const analysisCall = await db.receptionistCallLog.create({ data: { tenantId, clinicId: clinic.id, retellCallId: `analysis-${side}-${tenantId}`, direction: 'inbound', outcome: 'ESCALATED' } });
  const branchlessRequest = await db.appointmentRequest.create({ data: { tenantId, callLogId: analysisCall.id, collectedName: `${lastName} Branchless`, status: 'PENDING_REVIEW', source: 'retell_analysis_review_only' } });
  await db.notificationEvent.create({ data: { tenantId, appointmentId: appointment.id, patientId: patient.id, recipientType: 'patient', channel: 'sms', source: 'receptionist.appointment_confirmation', idempotencyKey: `confirm-${side}-${tenantId}` } });
  const optOut = await db.receptionistOptOut.create({ data: { tenantId, clinicId: clinic.id, channel: 'VOICE', contactPhone: phone, reason: `${lastName} asked` } });

  const agent = await db.receptionistAgent.create({ data: { tenantId, clinicId: clinic.id, name: `Agent ${side}` } });
  const campaign = await db.receptionistCampaign.create({ data: { tenantId, clinicId: clinic.id, name: `Studio ${side}`, offerTitle: 'Offer', offerDescription: 'Offer', offerScript: 'Offer', appointmentType: 'Visit' } });
  const intakeField = await db.receptionistIntakeField.create({ data: { tenantId, campaignId: campaign.id, fieldType: 'FIRST_NAME', label: 'First name', aiQuestion: 'First name?' } });
  const closure = await db.receptionistClosure.create({ data: { tenantId, clinicId: clinic.id, startsOn: new Date('2030-03-01'), endsOn: new Date('2030-03-02'), reason: `${side} holiday` } });
  await db.receptionistClinicKnowledge.create({ data: { tenantId, clinicId: clinic.id, draft: {}, draftRevision: 1 } });

  const outbound = await db.receptionistOutboundCampaign.create({ data: { tenantId, clinicId: clinic.id, defaultBranchId: branchId, name: `Outbound ${side}`, script: 'Hello', purpose: 'APPOINTMENT_REMINDER', legalBasis: 'TREATMENT_OPERATIONS', policyVersion: 'v1' } });
  const target = await db.receptionistCallTarget.create({ data: { tenantId, campaignId: outbound.id, patientId: patient.id, firstName, lastName, phone } });
  const outboundCall = await db.receptionistCallLog.create({ data: {
    tenantId, clinicId: clinic.id, outboundCampaignId: outbound.id, targetId: target.id, retellCallId: `out-${side}-${tenantId}`,
    callerName: `${firstName} ${lastName}`, callerPhone: phone, direction: 'outbound', transcriptSummary: `${lastName} outbound summary`, outcome: 'NO_ANSWER',
  } });

  Object.assign(ids, {
    [`provider${side}`]: provider.id, [`clinic${side}`]: clinic.id, [`location${side}`]: location.id, [`patient${side}`]: patient.id,
    [`lead${side}`]: lead.id, [`appointment${side}`]: appointment.id, [`callLog${side}`]: callLog.id, [`request${side}`]: request.id,
    [`branchlessRequest${side}`]: branchlessRequest.id, [`optOut${side}`]: optOut.id, [`agent${side}`]: agent.id,
    [`campaign${side}`]: campaign.id, [`intakeField${side}`]: intakeField.id, [`closure${side}`]: closure.id,
    [`outbound${side}`]: outbound.id, [`target${side}`]: target.id, [`outboundCall${side}`]: outboundCall.id,
  });
}

/** A clinic line serving both branches, plus an outbound campaign assigned to branch A. */
async function seedShared() {
  const clinic = await db.receptionistClinic.create({ data: { tenantId, name: 'Shared Clinic', phone: digits(), country: 'US', timezone: 'America/New_York', defaultLanguage: 'en-US' } });
  for (const side of ['A', 'B'] as const) {
    const location = await db.receptionistLocation.create({ data: { tenantId, clinicId: clinic.id, branchId: ids[`branch${side}`]!, name: `Shared ${side}`, address: 'Shared Way' } });
    ids[`sharedLocation${side}`] = location.id;
  }
  const callLog = await db.receptionistCallLog.create({ data: { tenantId, clinicId: clinic.id, retellCallId: `shared-${tenantId}`, direction: 'inbound', outcome: 'ESCALATED' } });
  const request = await db.appointmentRequest.create({ data: { tenantId, callLogId: callLog.id, collectedName: 'Sharedline Caller', status: 'PENDING_REVIEW', source: 'retell_analysis_review_only' } });
  const optOut = await db.receptionistOptOut.create({ data: { tenantId, channel: 'VOICE', contactPhone: '+15550009999', reason: 'tenant wide note' } });
  const outbound = await db.receptionistOutboundCampaign.create({ data: { tenantId, clinicId: clinic.id, defaultBranchId: ids.branchA!, name: 'Outbound Shared', script: 'Hello', purpose: 'APPOINTMENT_REMINDER', legalBasis: 'TREATMENT_OPERATIONS', policyVersion: 'v1' } });
  // Added by a tenant-wide user: a branch-B patient inside a branch-A campaign.
  await db.receptionistCallTarget.create({ data: { tenantId, campaignId: outbound.id, patientId: ids.patientB!, firstName: 'Bravo', lastName: 'Bishop', phone: '+15550003333' } });
  Object.assign(ids, { clinicShared: clinic.id, requestShared: request.id, optOutShared: optOut.id, outboundShared: outbound.id });
}

beforeAll(async () => {
  app = await buildApp();
  for (const [id, label] of [[tenantId, 'two-branch'], [soloTenantId, 'one-branch']] as const) {
    await db.tenant.create({ data: { id, name: `Isolation ${label}`, slug: `isolation-${label}-${id.slice(0, 8)}` } });
    for (const featureKey of ['ai_receptionist', 'device_integration']) {
      await db.tenantFeatureEntitlement.create({ data: { tenantId: id, featureKey, enabled: true, source: 'test' } });
    }
  }
  for (const side of ['A', 'B'] as const) {
    ids[`branch${side}`] = (await db.branch.create({ data: { tenantId, name: `Branch ${side}`, location: `${side} town`, timezone: 'America/New_York' } })).id;
  }
  const soloBranch = await db.branch.create({ data: { tenantId: soloTenantId, name: 'Only Branch', location: 'Town', timezone: 'America/New_York' } });
  const user = async (tenant: string, role: Role, branchId: string | null, key: string) =>
    (await db.user.create({ data: { tenantId: tenant, email: `${key}-${tenant}@test.invalid`, displayName: key, role, branchId } })).id;
  managerA = { id: await user(tenantId, 'MANAGER', ids.branchA!, 'manager-a'), role: 'MANAGER', tenant: tenantId };
  frontA = { id: await user(tenantId, 'FRONT_DESK', ids.branchA!, 'front-a'), role: 'FRONT_DESK', tenant: tenantId };
  frontB = { id: await user(tenantId, 'FRONT_DESK', ids.branchB!, 'front-b'), role: 'FRONT_DESK', tenant: tenantId };
  admin = { id: await user(tenantId, 'ADMIN', null, 'admin'), role: 'ADMIN', tenant: tenantId };
  ownerInA = { id: await user(tenantId, 'OWNER', null, 'owner'), role: 'OWNER', tenant: tenantId, branch: ids.branchA };
  soloManager = { id: await user(soloTenantId, 'MANAGER', soloBranch.id, 'solo-manager'), role: 'MANAGER', tenant: soloTenantId };
  await seedSide('A', 'Alpha', 'Ames', '+15550001111');
  await seedSide('B', 'Bravo', 'Bishop', BRAVO_PHONE);
  await seedShared();
  for (const tenant of [tenantId, soloTenantId]) {
    await db.deviceProviderSyncLog.create({ data: { tenantId: tenant, providerKind: 'device', providerKey: 'synthetic', direction: 'inbound', event: 'webhook', status: 'processed', message: 'Normalized 1 reading(s), 0 alert(s)' } });
  }
});

afterAll(async () => { await app.close(); });

/** Nothing that identifies the branch-B patient may appear in a response. */
function expectNoBravo(text: string) {
  expect(text).not.toContain('Bravo');
  expect(text).not.toContain('Bishop');
  expect(text).not.toContain(BRAVO_PHONE);
}

describe('receptionist reads are limited to the caller\'s branch', () => {
  it('GET /appointment-requests', async () => {
    const res = await call(frontA, 'GET', '/appointment-requests');
    expect(res.status).toBe(200);
    const listed = res.json().data.map((row: { id: string }) => row.id).sort();
    expect(listed).toEqual([ids.requestA, ids.branchlessRequestA].sort());
    expectNoBravo(res.text);
  });

  it('GET /appointment-requests/:id', async () => {
    expect((await call(frontA, 'GET', `/appointment-requests/${ids.requestA}`)).status).toBe(200);
    expect((await call(frontA, 'GET', `/appointment-requests/${ids.requestB}`)).status).toBe(404);
    expect((await call(frontA, 'GET', `/appointment-requests/${ids.branchlessRequestB}`)).status).toBe(404);
    expect((await call(frontA, 'GET', `/appointment-requests/${ids.requestShared}`)).status).toBe(404);
  });

  it('a request on a branch\'s own line stays visible there when the caller is registered elsewhere', async () => {
    const callLog = await db.receptionistCallLog.create({ data: { tenantId, clinicId: ids.clinicB!, retellCallId: `visitor-${tenantId}`, direction: 'inbound', outcome: 'ESCALATED' } });
    const row = await db.appointmentRequest.create({ data: { tenantId, callLogId: callLog.id, patientId: ids.patientA!, collectedName: 'Visiting Caller', status: 'MISSING_INFO', source: 'ai_receptionist' } });
    try {
      for (const actor of [frontA, frontB]) expect((await call(actor, 'GET', `/appointment-requests/${row.id}`)).status, actor.id).toBe(200);
    } finally {
      await db.appointmentRequest.delete({ where: { id: row.id } });
      await db.receptionistCallLog.delete({ where: { id: callLog.id } });
    }
  });

  it('GET /booking-requests', async () => {
    const res = await call(frontA, 'GET', '/booking-requests');
    expect(res.status).toBe(200);
    expect(res.json().map((row: { id: string }) => row.id).sort()).toEqual([ids.requestA, ids.branchlessRequestA].sort());
  });

  it('GET /confirmation-deliveries', async () => {
    const res = await call(frontA, 'GET', '/confirmation-deliveries');
    expect(res.status).toBe(200);
    expect(res.json()).toHaveLength(1);
    expectNoBravo(res.text);
  });

  it('GET /call-logs, /call-logs/summary and /call-logs/:id', async () => {
    const list = await call(frontA, 'GET', '/call-logs');
    expect(list.status).toBe(200);
    expectNoBravo(list.text);
    const summary = await call(frontA, 'GET', '/call-logs/summary');
    expect(summary.json()).toMatchObject({ inbound: 2, outbound: 1, pendingRequests: 2 });
    expect((await call(frontA, 'GET', `/call-logs/${ids.callLogA}`)).status).toBe(200);
    expect((await call(frontA, 'GET', `/call-logs/${ids.callLogB}`)).status).toBe(404);
  });

  it('GET /opt-outs', async () => {
    const res = await call(frontA, 'GET', '/opt-outs');
    expect(res.status).toBe(200);
    const rows = res.json() as Array<{ id: string; contactPhone: string | null; reason: string | null }>;
    expect(rows.map(row => row.id).sort()).toEqual([ids.optOutA, ids.optOutShared].sort());
    // A suppression with no branch of its own is listed, without the contact.
    const shared = rows.find(row => row.id === ids.optOutShared)!;
    expect(shared.contactPhone).not.toBe('+15550009999');
    expect(shared.reason).toBeNull();
    expectNoBravo(res.text);
  });

  it('GET /overview', async () => {
    const res = await call(frontA, 'GET', '/overview?period=30d');
    expect(res.status).toBe(200);
    expect(res.json().counts).toMatchObject({ inbound: 2, outbound: 1, pendingRequests: 2, clinics: 2 });
  });

  it('GET /outbound-campaigns', async () => {
    const res = await call(managerA, 'GET', '/outbound-campaigns');
    expect(res.status).toBe(200);
    expect(res.json().map((row: { id: string }) => row.id).sort()).toEqual([ids.outboundA, ids.outboundShared].sort());
  });

  it('GET /outbound-campaigns/:id', async () => {
    expect((await call(managerA, 'GET', `/outbound-campaigns/${ids.outboundB}`)).status).toBe(404);
    const shared = await call(managerA, 'GET', `/outbound-campaigns/${ids.outboundShared}`);
    expect(shared.status).toBe(200);
    expectNoBravo(shared.text);
  });

  it('GET /outbound-target-candidates', async () => {
    const res = await call(frontA, 'GET', `/outbound-target-candidates?campaignId=${ids.outboundA}`);
    expect(res.status).toBe(200);
    expect(res.text).toContain('Alpha');
    expectNoBravo(res.text);
    expect((await call(frontA, 'GET', `/outbound-target-candidates?campaignId=${ids.outboundB}`)).status).toBe(404);
  });

  it('a branch patient\'s appointment at another branch cannot be listed or attached to a call', async () => {
    const elsewhere = await db.appointment.create({ data: {
      tenantId, branchId: ids.branchB!, patientId: ids.patientA!, providerProfileId: ids.providerB!, service: 'Elsewhere Cardiology',
      startsAt: new Date('2030-02-02T15:00:00.000Z'), endsAt: new Date('2030-02-02T15:30:00.000Z'), status: 'CONFIRMED', channel: 'CALL',
    } });
    try {
      const url = `/outbound-target-candidates?campaignId=${ids.outboundA}`;
      expect((await call(admin, 'GET', url)).text).toContain('Elsewhere Cardiology');
      const limited = await call(frontA, 'GET', url);
      expect(limited.text).toContain(ids.appointmentA);
      expect(limited.text).not.toContain('Elsewhere Cardiology');
      expect(limited.text).not.toContain(elsewhere.id);

      const campaignId = ids.outboundShared!;
      const added = await call(managerA, 'POST', `/outbound-campaigns/${campaignId}/targets`, { targets: [{ patientId: ids.patientA, appointmentId: elsewhere.id }] });
      expect(added.status, added.text).toBe(409);
      expect(await db.receptionistCallTarget.count({ where: { tenantId, appointmentId: elsewhere.id } })).toBe(0);
    } finally {
      await db.receptionistCallTarget.deleteMany({ where: { tenantId, appointmentId: elsewhere.id } });
      await db.appointment.delete({ where: { id: elsewhere.id } });
    }
  });

  it('GET confirmations does not count another branch\'s recipient inside a visible campaign', async () => {
    const campaignId = ids.outboundShared!;
    const bravo = await db.receptionistCallTarget.findFirstOrThrow({ where: { tenantId, campaignId, patientId: ids.patientB! } });
    const { version } = await db.appointment.findUniqueOrThrow({ where: { id: ids.appointmentB! } });
    await db.appointment.update({ where: { id: ids.appointmentB! }, data: { patientConfirmedAt: new Date(), patientConfirmationSource: 'receptionist_call', patientConfirmedAppointmentVersion: version } });
    await db.receptionistCallTarget.update({ where: { id: bravo.id }, data: { appointmentId: ids.appointmentB! } });
    try {
      const counts = async (actor: Actor) => (await call(actor, 'GET', `/outbound-campaigns/${campaignId}/confirmations`)).json();
      expect(await counts(admin)).toMatchObject({ targets: 1, targetsWithAppointment: 1, patientConfirmed: 1 });
      expect(await counts(managerA)).toMatchObject({ targets: 0, targetsWithAppointment: 0, patientConfirmed: 0 });
    } finally {
      await db.receptionistCallTarget.update({ where: { id: bravo.id }, data: { appointmentId: null } });
      await db.appointment.update({ where: { id: ids.appointmentB! }, data: { patientConfirmedAt: null, patientConfirmationSource: null, patientConfirmedAppointmentVersion: null } });
    }
  });

  it('GET /outbound-campaigns/:id/targets', async () => {
    const own = await call(managerA, 'GET', `/outbound-campaigns/${ids.outboundA}/targets`);
    expect(own.json()).toHaveLength(1);
    expect((await call(managerA, 'GET', `/outbound-campaigns/${ids.outboundB}/targets`)).json()).toEqual([]);
    expectNoBravo((await call(managerA, 'GET', `/outbound-campaigns/${ids.outboundShared}/targets`)).text);
  });

  it('GET /outbound-campaigns/:id/confirmations and /reconciliations', async () => {
    for (const route of ['confirmations', 'reconciliations']) {
      expect((await call(managerA, 'GET', `/outbound-campaigns/${ids.outboundA}/${route}`)).status, route).toBe(200);
      expect((await call(managerA, 'GET', `/outbound-campaigns/${ids.outboundB}/${route}`)).status, route).toBe(404);
    }
  });

  it('GET reconciliations leaves out another branch\'s recipient inside a visible campaign', async () => {
    const campaignId = ids.outboundShared!;
    const bravo = await db.receptionistCallTarget.findFirstOrThrow({ where: { tenantId, campaignId, patientId: ids.patientB! } });
    const alpha = await db.receptionistCallTarget.create({ data: { tenantId, campaignId, patientId: ids.patientA!, firstName: 'Alpha', lastName: 'Ames', phone: '+15550001111' } });
    const callFor = async (targetId: string) => {
      const log = await db.receptionistCallLog.create({ data: { tenantId, clinicId: ids.clinicShared!, outboundCampaignId: campaignId, targetId, retellCallId: `reconcile-${targetId}`, direction: 'outbound', outcome: 'IN_PROGRESS' } });
      await db.receptionistCallTarget.update({ where: { id: targetId }, data: { lastOutcome: 'RECONCILIATION_REQUIRED', lastCallLogId: log.id } });
      return log.id;
    };
    const alphaCall = await callFor(alpha.id);
    const bravoCall = await callFor(bravo.id);
    try {
      const listed = async (actor: Actor) => (await call(actor, 'GET', `/outbound-campaigns/${campaignId}/reconciliations`)).json()
        .map((row: { localCallLogId: string }) => row.localCallLogId).sort();
      expect(await listed(admin)).toEqual([alphaCall, bravoCall].sort());
      expect(await listed(managerA)).toEqual([alphaCall]);
    } finally {
      await db.receptionistCallTarget.updateMany({ where: { id: { in: [alpha.id, bravo.id] } }, data: { lastOutcome: null, lastCallLogId: null } });
      await db.receptionistCallLog.deleteMany({ where: { id: { in: [alphaCall, bravoCall] } } });
      await db.receptionistCallTarget.delete({ where: { id: alpha.id } });
    }
  });

  it('GET /outbound-campaigns/:id/call-logs', async () => {
    const own = await call(managerA, 'GET', `/outbound-campaigns/${ids.outboundA}/call-logs`);
    expect(own.json()).toHaveLength(1);
    expect((await call(managerA, 'GET', `/outbound-campaigns/${ids.outboundB}/call-logs`)).status).toBe(404);
  });

  it('GET /clinics, /locations, /scheduling-branches and /hours-status', async () => {
    for (const url of ['/clinics', '/locations', '/scheduling-branches', '/hours-status']) {
      const res = await call(frontA, 'GET', url);
      expect(res.status, url).toBe(200);
      expect(res.text, url).not.toContain('Clinic B');
      expect(res.text, url).not.toContain('Line B');
      expect(res.text, url).not.toContain('Branch B');
    }
  });

  it('GET /campaigns and /agents', async () => {
    for (const url of ['/campaigns', '/agents']) {
      const res = await call(managerA, 'GET', url);
      expect(res.status, url).toBe(200);
      expect(res.text, url).not.toContain('Studio B');
      expect(res.text, url).not.toContain('Agent B');
    }
  });

  it('GET another branch\'s campaign, clinic configuration and deployment state', async () => {
    const urls = [
      `/campaigns/${ids.campaignB}`, `/campaigns/${ids.campaignB}/readiness`, `/campaigns/${ids.campaignB}/preview`,
      `/campaigns/${ids.campaignB}/prompt`, `/campaigns/${ids.campaignB}/voice-line-configuration`,
      `/campaigns/${ids.campaignB}/retell-config`, `/campaigns/${ids.campaignB}/deployments/latest`,
      `/campaigns/${ids.campaignB}/deployment-diff`, `/clinics/${ids.clinicB}/closures`, `/clinics/${ids.clinicB}/knowledge`,
      `/intake-fields?campaignId=${ids.campaignB}`, `/voice-line-status?campaignId=${ids.campaignB}`,
      `/voice-line-status?clinicId=${ids.clinicB}`, `/retell-status?clinicId=${ids.clinicB}`,
    ];
    for (const url of urls) expect((await call(managerA, 'GET', url)).status, url).toBe(404);
    expect((await call(managerA, 'GET', `/clinics/${ids.clinicA}/knowledge`)).status).toBe(200);
    expect((await call(managerA, 'GET', `/intake-fields?campaignId=${ids.campaignA}`)).status).toBe(200);
    const unscoped = await call(managerA, 'GET', '/voice-line-status');
    expect(unscoped.status).toBe(200);
    expect(unscoped.text).not.toContain('Agent B');
  });
});

describe('receptionist writes are limited to the caller\'s branch', () => {
  async function refused(actor: Actor, method: Method, url: string, payload?: object) {
    const res = await call(actor, method, url, payload);
    expect([403, 404], `${method} ${url} answered ${res.status}: ${res.text}`).toContain(res.status);
  }
  const requestStatus = async (id: string) => (await db.appointmentRequest.findUniqueOrThrow({ where: { id } })).status;

  it('PATCH /appointment-requests/:id and /booking-requests/:id', async () => {
    const body = { status: 'REJECTED', outcomeReason: 'Not for this branch' };
    await refused(frontA, 'PATCH', `/appointment-requests/${ids.requestB}`, body);
    await refused(frontA, 'PATCH', `/booking-requests/${ids.requestB}`, body);
    expect(await requestStatus(ids.requestB!)).toBe('PENDING_REVIEW');
  });

  it('POST /appointment-requests/:id/book', async () => {
    const before = await db.appointment.count({ where: { tenantId } });
    await refused(managerA, 'POST', `/appointment-requests/${ids.requestB}/book`, {
      createPatient: { firstName: 'Cross', lastName: 'Booking' }, providerProfileId: ids.providerA,
      startsAt: '2030-02-04T15:00:00.000Z', service: 'Routine visit', acknowledgeRequestDifferences: true,
    });
    expect(await db.appointment.count({ where: { tenantId } })).toBe(before);
    expect(await requestStatus(ids.requestB!)).toBe('PENDING_REVIEW');
  });

  it('POST /booking-requests/:id/reconcile', async () => {
    await refused(frontA, 'POST', `/booking-requests/${ids.requestB}/reconcile`, {
      appointmentId: ids.appointmentB, outcomeReason: 'Matched by phone', acknowledgeRequestDifferences: true,
    });
    expect(await requestStatus(ids.requestB!)).toBe('PENDING_REVIEW');
  });

  it('PATCH call-log human-only and operator-review', async () => {
    await refused(managerA, 'PATCH', `/call-logs/${ids.callLogB}/human-only`, { humanOnly: true, reason: 'Caller asked' });
    await refused(managerA, 'PATCH', `/call-logs/${ids.callLogB}/operator-review`, {
      operation: 'SAVE_DRAFT', expectedRevision: 0, operationalNotes: { summary: 'x', actionsTaken: [] }, unresolvedActionItems: [],
    });
  });

  it('POST and DELETE /opt-outs', async () => {
    await refused(managerA, 'POST', '/opt-outs', { clinicId: ids.clinicB, channel: 'VOICE', contactPhone: '+15550004444', reason: 'Asked to stop' });
    await refused(ownerInA, 'DELETE', `/opt-outs/${ids.optOutB}`, { reason: 'Wrong number', acknowledgeReactivationRisk: true });
    expect((await db.receptionistOptOut.findUniqueOrThrow({ where: { id: ids.optOutB } })).revokedAt).toBeNull();
    expect(await db.receptionistOptOut.count({ where: { tenantId, contactPhone: '+15550004444' } })).toBe(0);
  });

  it('POST, PATCH and approve /outbound-campaigns', async () => {
    const base = { name: 'New', script: 'Hello there', purpose: 'APPOINTMENT_REMINDER', legalBasis: 'TREATMENT_OPERATIONS', policyVersion: 'v1.0' };
    await refused(managerA, 'POST', '/outbound-campaigns', { ...base, clinicId: ids.clinicB, defaultBranchId: ids.branchB });
    await refused(managerA, 'POST', '/outbound-campaigns', { ...base, clinicId: ids.clinicShared, defaultBranchId: ids.branchB });
    await refused(managerA, 'PATCH', `/outbound-campaigns/${ids.outboundB}`, { name: 'Taken over' });
    await refused(managerA, 'PATCH', `/outbound-campaigns/${ids.outboundShared}`, { defaultBranchId: ids.branchB });
    await refused(ownerInA, 'POST', `/outbound-campaigns/${ids.outboundB}/approve`, { approvalConfirmed: true, status: 'RUNNING' });
    expect((await db.receptionistOutboundCampaign.findUniqueOrThrow({ where: { id: ids.outboundB } })).name).toBe('Outbound B');
    expect(await db.receptionistOutboundCampaign.count({ where: { tenantId, name: 'New' } })).toBe(0);
  });

  it('POST and DELETE outbound targets', async () => {
    const count = () => db.receptionistCallTarget.count({ where: { tenantId } });
    const before = await count();
    await refused(managerA, 'POST', `/outbound-campaigns/${ids.outboundB}/targets`, { targets: [{ patientId: ids.patientA }] });
    const foreignPatient = await call(managerA, 'POST', `/outbound-campaigns/${ids.outboundA}/targets`, { targets: [{ patientId: ids.patientB }] });
    expect(foreignPatient.status, foreignPatient.text).toBe(409);
    const foreignLead = await call(managerA, 'POST', `/outbound-campaigns/${ids.outboundA}/targets`, { targets: [{ leadId: ids.leadB }] });
    expect(foreignLead.status, foreignLead.text).toBe(409);
    await refused(managerA, 'DELETE', `/outbound-campaigns/${ids.outboundB}/targets/${ids.targetB}`);
    await refused(ownerInA, 'POST', `/outbound-campaigns/${ids.outboundB}/live-test-target`, { acknowledgeAuthorizedSyntheticRecipient: true });
    expect(await count()).toBe(before);
  });

  it('launch, verify-clear, call and provider-sync', async () => {
    const token = randomUUID();
    await refused(managerA, 'POST', `/outbound-campaigns/${ids.outboundB}/launch-attempts`, { token });
    await refused(managerA, 'POST', `/outbound-campaigns/${ids.outboundB}/launch-attempts/${token}/verify-clear`, {});
    await refused(managerA, 'POST', `/outbound-campaigns/${ids.outboundB}/call`, { targetId: ids.targetB });
    await refused(managerA, 'POST', `/outbound-campaigns/${ids.outboundB}/call-logs/${ids.outboundCallB}/provider-sync`, {});
    expect(await db.idempotencyKey.count({ where: { tenantId, key: { contains: token } } })).toBe(0);
  });

  it('clinics and locations', async () => {
    await refused(managerA, 'PATCH', `/clinics/${ids.clinicB}`, { name: 'Renamed' });
    await refused(managerA, 'PATCH', `/clinics/${ids.clinicShared}`, { name: 'Renamed' });
    await refused(managerA, 'DELETE', `/clinics/${ids.clinicB}`);
    await refused(managerA, 'POST', '/locations', { clinicId: ids.clinicB, branchId: ids.branchA, name: 'Intruder', address: '2 Synthetic Way' });
    await refused(managerA, 'POST', '/locations', { clinicId: ids.clinicA, branchId: ids.branchB, name: 'Intruder', address: '2 Synthetic Way' });
    await refused(managerA, 'PATCH', `/locations/${ids.locationB}`, { name: 'Renamed' });
    await refused(managerA, 'PATCH', `/locations/${ids.locationA}`, { branchId: ids.branchB });
    await refused(managerA, 'DELETE', `/locations/${ids.locationB}`);
    expect(await db.receptionistClinic.count({ where: { tenantId, name: 'Renamed' } })).toBe(0);
    expect(await db.receptionistLocation.count({ where: { tenantId, name: { in: ['Intruder', 'Renamed'] } } })).toBe(0);
    expect(await db.receptionistLocation.count({ where: { id: ids.locationB } })).toBe(1);
  });

  it('agents', async () => {
    await refused(managerA, 'POST', '/agents', { clinicId: ids.clinicB, name: 'Intruder', voice: 'alloy' });
    await refused(managerA, 'PATCH', `/agents/${ids.agentB}`, { name: 'Renamed' });
    await refused(managerA, 'POST', `/agents/${ids.agentB}/verify-provider`);
    await refused(managerA, 'POST', `/agents/${ids.agentB}/adopt-provider-values`);
    await refused(managerA, 'DELETE', `/agents/${ids.agentB}`);
    expect((await db.receptionistAgent.findUniqueOrThrow({ where: { id: ids.agentB } })).name).toBe('Agent B');
    expect(await db.receptionistAgent.count({ where: { tenantId, name: 'Intruder' } })).toBe(0);
  });

  it('studio campaigns and deployment', async () => {
    await refused(managerA, 'POST', '/campaigns', { clinicId: ids.clinicB, name: 'Intruder', offerTitle: 'Offer', offerDescription: 'Offer', offerScript: 'Offer', appointmentType: 'Visit' });
    await refused(managerA, 'PATCH', `/campaigns/${ids.campaignB}`, { name: 'Renamed' });
    for (const action of ['activate', 'pause', 'archive', 'deploy']) await refused(managerA, 'POST', `/campaigns/${ids.campaignB}/${action}`, {});
    await refused(managerA, 'DELETE', `/campaigns/${ids.campaignB}`);
    const row = await db.receptionistCampaign.findUniqueOrThrow({ where: { id: ids.campaignB } });
    expect([row.name, row.status]).toEqual(['Studio B', 'DRAFT']);
    expect(await db.receptionistCampaign.count({ where: { tenantId, name: 'Intruder' } })).toBe(0);
  });

  it('closures', async () => {
    const body = { startsOn: '2030-05-01', endsOn: '2030-05-02', reason: 'Maintenance' };
    await refused(managerA, 'POST', `/clinics/${ids.clinicB}/closures`, body);
    await refused(managerA, 'POST', `/clinics/${ids.clinicShared}/closures`, body);
    await refused(managerA, 'POST', `/clinics/${ids.clinicShared}/closures`, { ...body, locationId: ids.sharedLocationB });
    await refused(managerA, 'PATCH', `/closures/${ids.closureB}`, { reason: 'Changed' });
    await refused(managerA, 'DELETE', `/closures/${ids.closureB}`);
    expect((await db.receptionistClosure.findUniqueOrThrow({ where: { id: ids.closureB } })).reason).toBe('B holiday');
    // Closing your own location on a shared line stays possible.
    const own = await call(managerA, 'POST', `/clinics/${ids.clinicShared}/closures`, { ...body, locationId: ids.sharedLocationA });
    expect(own.status, own.text).toBe(201);
  });

  it('knowledge and intake fields', async () => {
    await refused(managerA, 'PUT', `/clinics/${ids.clinicB}/knowledge`, { expectedRevision: 1, draft: emptyKnowledgeDocument() });
    await refused(managerA, 'POST', `/clinics/${ids.clinicB}/knowledge/approve`, { expectedRevision: 1 });
    await refused(managerA, 'POST', '/intake-fields', { campaignId: ids.campaignB, fieldType: 'LAST_NAME', label: 'Last name', aiQuestion: 'Last name?' });
    await refused(managerA, 'PATCH', `/intake-fields/${ids.intakeFieldB}`, { label: 'Renamed' });
    await refused(managerA, 'POST', '/intake-fields/reorder', { campaignId: ids.campaignB, orderedIds: [ids.intakeFieldB] });
    await refused(managerA, 'DELETE', `/intake-fields/${ids.intakeFieldB}`);
    expect((await db.receptionistIntakeField.findMany({ where: { campaignId: ids.campaignB } })).map(row => row.label)).toEqual(['First name']);
  });
});

describe('tenant-wide and single-branch users keep their access', () => {
  it('an administrator still sees both branches', async () => {
    expect((await call(admin, 'GET', '/appointment-requests')).text).toContain('Bravo');
    expect((await call(admin, 'GET', `/outbound-campaigns/${ids.outboundB}`)).status).toBe(200);
    expect((await call(admin, 'GET', '/opt-outs')).text).toContain(BRAVO_PHONE);
  });
});

describe('connected-care sync logs', () => {
  const list = (actor: Actor) => app.inject({ method: 'GET', url: '/v1/connected-care/sync-logs', headers: headers(actor) });

  it('refuses a branch user when other branches share the tenant', async () => {
    expect((await list(managerA)).statusCode).toBe(403);
    expect((await list(admin)).statusCode).toBe(200);
  });

  it('still serves the manager of a single-branch clinic', async () => {
    const res = await list(soloManager);
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body)).toHaveLength(1);
  });
});
