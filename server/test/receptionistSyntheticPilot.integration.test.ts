import 'dotenv/config';

import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import type { FastifyInstance, LightMyRequestResponse } from 'fastify';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { signRetell } from './helpers/retellSignature';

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
const { env } = await import('../config/env');
const { fixtureDb: db } = await import('./helpers/fixtureDb');
const { compileIntakeContract, fingerprintJson, intakeFieldKey } = await import('../modules/receptionist/intakeContract');
const { generateSystemPrompt } = await import('../modules/receptionist/promptService');
const { disclosureEvidenceHash, renderRecordingDisclosure } = await import('../lib/receptionist/privacyLifecycle');
const {
  buildSyntheticReceptionistReceipt,
  canonicalJson,
  sha256,
  writeSyntheticReceptionistReceipt,
} = await import('../scripts/receptionistSyntheticPilotReceipt');

const PROVIDER_SIGNATURE_SECRET = 'mock-synthetic-receptionist-signature';
const SCENARIO_VERSION = 'v1.0.0';
const SCENARIO_INPUT = {
  scenarioVersion: SCENARIO_VERSION,
  clock: 'relative_utc_future_dates',
  providerMode: 'mocked_synthetic',
  dataClass: 'synthetic_only',
  journeys: ['inbound_canonical_booking', 'outbound_governed_booking', 'outbound_opt_out'],
  safety: [
    'forged_callback', 'cross_tenant_selector', 'callback_replay', 'recording_refusal',
    'identity_lockout', 'emergency_handoff', 'slot_collision', 'consent_gate',
    'dnc_gate', 'quiet_hours', 'concurrency_limit', 'spend_limit', 'kill_switch',
    'provider_acceptance_uncertainty',
  ],
} as const;

const originalProvider = {
  key: env.RETELL_API_KEY,
  from: env.RETELL_FROM_NUMBER,
  base: env.RETELL_BASE_URL,
};
const tenantIds: string[] = [];
let app: FastifyInstance;

type Json = Record<string, unknown>;

function auth(tenantId: string, userId: string) {
  return { authorization: `Bearer ${app.jwt.sign({ userId, tenantId, role: 'ADMIN', type: 'access' })}` };
}

function futureDate(daysAhead: number): string {
  const value = new Date();
  value.setUTCDate(value.getUTCDate() + daysAhead);
  return value.toISOString().slice(0, 10);
}

function minuteWindow(offset: number): { quietHoursStart: string; quietHoursEnd: string } {
  const now = new Date();
  const minute = now.getUTCHours() * 60 + now.getUTCMinutes();
  const format = (value: number) => `${String(Math.floor(value / 60) % 24).padStart(2, '0')}:${String(value % 60).padStart(2, '0')}`;
  return { quietHoursStart: format((minute + offset + 1440) % 1440), quietHoursEnd: format((minute + offset + 1 + 1440) % 1440) };
}

function json(response: LightMyRequestResponse): Json {
  return response.json() as Json;
}

function expectStatus(response: LightMyRequestResponse, status: number, label: string): void {
  expect(response.statusCode, `${label}: ${response.body.slice(0, 500)}`).toBe(status);
}

function signedInject(url: string, payload: unknown, secret = PROVIDER_SIGNATURE_SECRET) {
  const raw = JSON.stringify(payload);
  return app.inject({
    method: 'POST',
    url,
    headers: { 'content-type': 'application/json', 'x-retell-signature': signRetell(raw, secret) },
    payload: raw,
  });
}

async function createForeignTenant() {
  const tenantId = randomUUID();
  tenantIds.push(tenantId);
  await db.tenant.create({ data: { id: tenantId, name: 'Synthetic Foreign Tenant', slug: `synthetic-foreign-${tenantId.slice(0, 8)}` } });
  await db.tenantFeatureEntitlement.create({ data: { tenantId, featureKey: 'ai_receptionist', enabled: true, source: 'synthetic_pilot' } });
  const clinic = await db.receptionistClinic.create({ data: { tenantId, name: 'Foreign Front Desk', phone: '+12125550020', timezone: 'UTC' } });
  await db.receptionistAgent.create({ data: { tenantId, clinicId: clinic.id, name: 'Synthetic Foreign Agent' } });
  return { tenantId, clinicId: clinic.id };
}

async function createPrimaryFixture() {
  const tenantId = randomUUID();
  tenantIds.push(tenantId);
  await db.tenant.create({ data: { id: tenantId, name: 'Synthetic Pilot Clinic', slug: `synthetic-pilot-${tenantId.slice(0, 8)}` } });
  await db.tenantFeatureEntitlement.create({ data: { tenantId, featureKey: 'ai_receptionist', enabled: true, source: 'synthetic_pilot' } });
  await db.schedulingPolicy.create({ data: { tenantId, selfBookEnabled: true } });
  const branch = await db.branch.create({ data: { tenantId, name: 'Synthetic Main', location: 'Synthetic Location', timezone: 'UTC', active: true } });
  const admin = await db.user.create({ data: {
    tenantId, branchId: branch.id, role: 'ADMIN', active: true,
    email: `operator-${tenantId.slice(0, 8)}@synthetic.invalid`, displayName: 'Synthetic Operator',
  } });
  const providerUser = await db.user.create({ data: {
    tenantId, branchId: branch.id, role: 'PROVIDER', active: true,
    email: `provider-${tenantId.slice(0, 8)}@synthetic.invalid`, displayName: 'Synthetic Provider',
  } });
  const provider = await db.providerProfile.create({ data: { tenantId, branchId: branch.id, userId: providerUser.id, specialty: 'Primary Care' } });
  await db.providerAvailability.createMany({ data: Array.from({ length: 7 }, (_, dayOfWeek) => ({
    tenantId, branchId: branch.id, providerProfileId: provider.id, dayOfWeek,
    startMinute: 540, endMinute: 1020, slotMinutes: 30,
  })) });
  await db.serviceCatalogItem.create({ data: { tenantId, name: 'Consultation', category: 'general', defaultDurationMinutes: 30, active: true } });

  const inboundPatient = await db.patient.create({ data: {
    tenantId, branchId: branch.id, firstName: 'Synthetic', lastName: 'Inbound',
    phone: '+12125550101', dateOfBirth: new Date('1990-01-02T00:00:00.000Z'), lifecycleStage: 'ACTIVE', tags: [],
  } });
  const outboundPatient = await db.patient.create({ data: {
    tenantId, branchId: branch.id, firstName: 'Synthetic', lastName: 'Outbound',
    phone: '+12125550102', dateOfBirth: new Date('1992-02-03T00:00:00.000Z'), lifecycleStage: 'ACTIVE', tags: [],
  } });
  const optOutPatient = await db.patient.create({ data: {
    tenantId, branchId: branch.id, firstName: 'Synthetic', lastName: 'Optout',
    phone: '+12125550103', dateOfBirth: new Date('1993-03-04T00:00:00.000Z'), lifecycleStage: 'ACTIVE', tags: [],
  } });
  const gatePatient = await db.patient.create({ data: {
    tenantId, branchId: branch.id, firstName: 'Synthetic', lastName: 'Gate',
    phone: '+12125550104', dateOfBirth: new Date('1994-04-05T00:00:00.000Z'), lifecycleStage: 'ACTIVE', tags: [],
  } });
  const uncertaintyPatient = await db.patient.create({ data: {
    tenantId, branchId: branch.id, firstName: 'Synthetic', lastName: 'Uncertainty',
    phone: '+12125550105', dateOfBirth: new Date('1995-05-06T00:00:00.000Z'), lifecycleStage: 'ACTIVE', tags: [],
  } });

  const clinic = await db.receptionistClinic.create({ data: {
    tenantId, name: 'Synthetic Front Desk', phone: '+12125550010', timezone: 'UTC',
    complianceDisclosure: 'This is an AI receptionist. This synthetic call may be recorded only with your explicit permission.',
    humanFallbackNumber: '+12125550011',
  } });
  const location = await db.receptionistLocation.create({ data: {
    tenantId, clinicId: clinic.id, branchId: branch.id, name: 'Synthetic Main', address: 'Synthetic Location', active: true,
  } });

  const reasonField = {
    id: '10000000-0000-4000-8000-000000000001', fieldType: 'REASON_FOR_VISIT' as const,
    label: 'Visit reason category', aiQuestion: 'What general category best describes the visit?',
    required: true, confirmationRequired: false, sortOrder: 0, options: [],
  };
  const noteField = {
    id: '10000000-0000-4000-8000-000000000002', fieldType: 'CUSTOM_TEXT' as const,
    label: 'Front desk note', aiQuestion: 'Is there a short scheduling note for the front desk?',
    required: true, confirmationRequired: true, sortOrder: 1, options: [],
  };
  const consentField = {
    id: '10000000-0000-4000-8000-000000000003', fieldType: 'CONSENT' as const,
    label: 'Messaging permission', aiQuestion: 'May the clinic send transactional appointment updates?',
    required: true, confirmationRequired: false, sortOrder: 2, options: [],
  };
  const campaignId = randomUUID();
  const toolUrl = `${env.PUBLIC_API_URL.replace(/\/$/, '')}/v1/receptionist/webhooks/retell/fn?clinicId=${clinic.id}`;
  const contract = compileIntakeContract({
    campaignId, revision: 1, appointmentType: 'Consultation', eligibleLocations: [{ id: location.id, name: location.name }],
    fields: [reasonField, noteField, consentField], toolUrl,
  });
  const providerAgentId = `agent_${tenantId.replaceAll('-', '')}`;
  const responseEngineId = `llm_${tenantId.replaceAll('-', '')}`;
  const responseGraphFingerprint = 'a'.repeat(64);
  const providerToolFingerprint = fingerprintJson({
    tool: contract.snapshot.bookAppointmentToolContract,
    engine: { type: 'retell-llm', id: responseEngineId, version: 1, graphFingerprint: responseGraphFingerprint },
  });
  const attestedSnapshot = { ...contract.snapshot, providerEffectiveDynamicVariables: {} };
  const attestedAt = new Date();
  const agent = await db.receptionistAgent.create({ data: {
    tenantId, clinicId: clinic.id, name: 'Avery Synthetic', active: true,
    providerAgentId, providerVersionTag: 'prod', providerVersion: 1,
    providerStatus: 'VERIFIED', providerPublished: true, providerAssignedTags: ['prod'], providerFingerprint: 'b'.repeat(64),
    providerWebhookUrl: `${env.PUBLIC_API_URL.replace(/\/$/, '')}/v1/receptionist/webhooks/retell`,
    providerWebhookEvents: ['call_started', 'call_ended', 'call_analyzed'],
    providerDataStorageSetting: 'basic_attributes_only', providerSignedUrl: true,
    providerResponseEngineType: 'retell-llm', providerResponseEngineId: responseEngineId,
    providerResponseEngineVersion: 1, providerResponseEngineGraphFingerprint: responseGraphFingerprint,
    providerEffectiveDynamicVariables: {}, providerBookToolSchema: contract.snapshot.bookAppointmentToolContract as never,
    providerBookToolFingerprint: providerToolFingerprint, providerToolCallStrictMode: true,
    providerConfigRevision: 1, providerVerifiedRevision: 1, providerVerifiedAt: attestedAt,
    providerVerificationExpiresAt: new Date(attestedAt.getTime() + 60 * 60 * 1_000),
  } });
  await db.receptionistCampaign.create({ data: {
    id: campaignId, tenantId, clinicId: clinic.id, agentId: agent.id,
    name: 'Synthetic Attested Booking', status: 'ACTIVE',
    offerTitle: 'Appointment', offerDescription: 'Schedule synthetic care', offerScript: 'Offer an appointment.',
    appointmentType: 'Consultation', eligibleLocationIds: [location.id], intakeSchemaRevision: 1,
    intakeSchemaSnapshot: attestedSnapshot as never, intakeSchemaFingerprint: fingerprintJson(attestedSnapshot),
    intakeToolFingerprint: providerToolFingerprint, intakeSchemaAttestedRevision: 1, intakeSchemaAttestedAt: attestedAt,
    intakeSchemaProviderAgentId: providerAgentId, intakeSchemaProviderVersion: 1,
    intakeSchemaResponseEngineId: responseEngineId, intakeSchemaResponseEngineVersion: 1,
    smsConfirmation: true, emailConfirmation: false,
  } });

  return {
    tenantId, branch, admin, provider, providerUser, clinic, location, agent, campaignId, contract,
    providerAgentId, providerVersion: 1,
    inboundPatient, outboundPatient, optOutPatient, gatePatient, uncertaintyPatient,
    reasonKey: intakeFieldKey(reasonField), noteKey: intakeFieldKey(noteField),
  };
}

type Fixture = Awaited<ReturnType<typeof createPrimaryFixture>>;

function providerCall(fixture: Fixture, input: { id: string; direction: 'inbound' | 'outbound'; participant: string }) {
  return {
    call_id: input.id,
    agent_id: fixture.providerAgentId,
    agent_version: fixture.providerVersion,
    direction: input.direction,
    from_number: input.direction === 'inbound' ? input.participant : env.RETELL_FROM_NUMBER,
    to_number: input.direction === 'inbound' ? fixture.clinic.phone : input.participant,
  };
}

function tool(fixture: Fixture, call: ReturnType<typeof providerCall>, name: string, args: Record<string, unknown>) {
  return signedInject(
    `/v1/receptionist/webhooks/retell/fn?clinicId=${fixture.clinic.id}&campaignId=${fixture.campaignId}`,
    { name, args, call },
  );
}

async function startCall(fixture: Fixture, call: ReturnType<typeof providerCall>) {
  return signedInject(
    `/v1/receptionist/webhooks/retell?clinicId=${fixture.clinic.id}&campaignId=${fixture.campaignId}`,
    { event: 'call_started', call },
  );
}

async function finishCall(fixture: Fixture, call: ReturnType<typeof providerCall>, outcome: string, durationMs = 31_000) {
  return signedInject(
    `/v1/receptionist/webhooks/retell?clinicId=${fixture.clinic.id}&campaignId=${fixture.campaignId}`,
    { event: 'call_analyzed', call: { ...call, duration_ms: durationMs, call_analysis: { custom_analysis_data: { outcome } } } },
  );
}

function bookingArgs(fixture: Fixture, date: string, time: string, suffix: string) {
  return {
    first_name: 'Synthetic', last_name: suffix,
    appointment_date: date, appointment_time: time, service: 'Consultation', location_id: fixture.location.id,
    intake_contract_fingerprint: fixture.contract.snapshot.semanticFingerprint, intake_schema_revision: 1,
    booking_confirmed: true, reason_for_visit: 'Routine consultation',
    [fixture.noteKey]: 'Synthetic scheduling note', [`${fixture.noteKey}_confirmed`]: true,
    messaging_consent: false,
  };
}

async function createOutboundCampaign(fixture: Fixture, input: { name: string; quiet: { quietHoursStart: string; quietHoursEnd: string } }) {
  const created = await app.inject({
    method: 'POST', url: '/v1/receptionist/outbound-campaigns', headers: auth(fixture.tenantId, fixture.admin.id),
    payload: {
      clinicId: fixture.clinic.id, agentId: fixture.agent.id, receptionistCampaignId: fixture.campaignId,
      name: input.name, script: 'Offer a synthetic appointment.',
      purpose: 'PATIENT_REACTIVATION', legalBasis: 'EXPLICIT_CONSENT', policyVersion: 'SYNTHETIC-PILOT-1',
      bookingMode: 'DIRECT_BOOKING_IF_SLOT_AVAILABLE', defaultBranchId: fixture.branch.id,
      defaultService: 'Consultation', requiredFields: ['firstName', 'lastName', 'phone'], ...input.quiet,
    },
  });
  expectStatus(created, 201, 'create outbound campaign');
  const campaignId = String(json(created).id);
  const approved = await app.inject({
    method: 'POST', url: `/v1/receptionist/outbound-campaigns/${campaignId}/approve`, headers: auth(fixture.tenantId, fixture.admin.id),
    payload: { approvalConfirmed: true, status: 'RUNNING' },
  });
  expectStatus(approved, 200, 'approve outbound campaign');
  return campaignId;
}

async function addTarget(fixture: Fixture, campaignId: string, patient: { id: string; phone: string | null; firstName: string; lastName: string }) {
  const added = await app.inject({
    method: 'POST', url: `/v1/receptionist/outbound-campaigns/${campaignId}/targets`, headers: auth(fixture.tenantId, fixture.admin.id),
    payload: { targets: [{ patientId: patient.id, phone: patient.phone, firstName: patient.firstName, lastName: patient.lastName }] },
  });
  expectStatus(added, 201, 'add outbound target');
  return db.receptionistCallTarget.findFirstOrThrow({ where: { tenantId: fixture.tenantId, campaignId, patientId: patient.id } });
}

async function launch(fixture: Fixture, campaignId: string, target: { id: string; phone: string; firstName: string | null; lastName: string | null }) {
  const token = randomUUID();
  const registered = await app.inject({
    method: 'POST', url: `/v1/receptionist/outbound-campaigns/${campaignId}/launch-attempts`, headers: auth(fixture.tenantId, fixture.admin.id), payload: { token },
  });
  expectStatus(registered, 200, 'register launch attempt');
  return app.inject({
    method: 'POST', url: `/v1/receptionist/outbound-campaigns/${campaignId}/call`, headers: auth(fixture.tenantId, fixture.admin.id),
    payload: { targetId: target.id, phone: target.phone, firstName: target.firstName, lastName: target.lastName, clientAttemptToken: token },
  });
}

async function recordVoiceConsent(fixture: Fixture, patientId: string) {
  return db.receptionistVoiceConsentEvent.create({ data: {
    tenantId: fixture.tenantId, patientId, purpose: 'PATIENT_REACTIVATION', granted: true,
    policyVersion: 'SYNTHETIC-PILOT-1', disclosureTextHash: disclosureEvidenceHash('synthetic outbound disclosure'),
    evidenceReference: `synthetic:${randomUUID()}`, captureMethod: 'staff_attestation', source: 'staff_attested',
    actorUserId: fixture.admin.id, jurisdiction: 'US-NY',
  } });
}

beforeAll(async () => {
  env.RETELL_API_KEY = PROVIDER_SIGNATURE_SECRET;
  env.RETELL_FROM_NUMBER = '+12125550001';
  env.RETELL_BASE_URL = 'https://synthetic-provider.invalid';
  app = await buildApp();
}, 60_000);

afterAll(async () => {
  env.RETELL_API_KEY = originalProvider.key;
  env.RETELL_FROM_NUMBER = originalProvider.from;
  env.RETELL_BASE_URL = originalProvider.base;
  vi.unstubAllGlobals();
  for (const tenantId of tenantIds.reverse()) await db.tenant.delete({ where: { id: tenantId } }).catch(() => undefined);
  await app?.close();
  await db.$disconnect();
});

describe('offline synthetic AI receptionist pilot', () => {
  it('executes inbound, outbound, persistence, governance, replay, and safety journeys and emits only redacted evidence', async () => {
    const fixture = await createPrimaryFixture();
    const foreign = await createForeignTenant();
    const safetyChecks: Array<{ control: string; status: 'passed'; observed: string }> = [];

    const disclosure = renderRecordingDisclosure({
      agentName: fixture.agent.name, clinicName: fixture.clinic.name, clinicDisclosure: fixture.clinic.complianceDisclosure,
    });
    const prompt = generateSystemPrompt({
      clinic: {
        id: fixture.clinic.id, name: fixture.clinic.name, phone: fixture.clinic.phone, timezone: fixture.clinic.timezone,
        defaultLanguage: fixture.clinic.defaultLanguage, complianceDisclosure: fixture.clinic.complianceDisclosure,
        humanFallbackNumber: fixture.clinic.humanFallbackNumber, doNotContactPolicy: fixture.clinic.doNotContactPolicy,
      },
      agent: { name: fixture.agent.name, voice: fixture.agent.voice, tone: fixture.agent.tone, language: fixture.agent.language },
      campaign: {
        id: fixture.campaignId, name: 'Synthetic Attested Booking', campaignType: 'inbound', offerTitle: 'Appointment',
        offerDescription: 'Schedule synthetic care', offerScript: 'Offer an appointment.', appointmentType: 'Consultation',
        eligibleLocationIds: [fixture.location.id], smsConfirmation: true, emailConfirmation: false,
      },
      locations: [{ id: fixture.location.id, name: fixture.location.name, address: fixture.location.address }],
      intakeFields: [],
    });
    expect(disclosure).toMatch(/AI|artificial intelligence/i);
    expect(prompt).toMatch(/record_recording_preference/);
    expect(prompt).toMatch(/explicit answer/i);
    safetyChecks.push({ control: 'mandatory_ai_identity_and_recording_disclosure', status: 'passed', observed: 'versioned disclosure and explicit preference tool required' });

    const forgedId = `forged-${randomUUID()}`;
    const forgedCall = providerCall(fixture, { id: forgedId, direction: 'inbound', participant: '+12125550901' });
    const forged = await signedInject('/v1/receptionist/webhooks/retell', { event: 'call_started', call: forgedCall }, 'wrong-synthetic-signature');
    expectStatus(forged, 401, 'forged callback');
    expect(await db.receptionistCallLog.count({ where: { retellCallId: forgedId } })).toBe(0);
    safetyChecks.push({ control: 'forged_callback', status: 'passed', observed: 'signature rejected before persistence' });

    const crossTenantId = `cross-${randomUUID()}`;
    const cross = await signedInject(`/v1/receptionist/webhooks/retell?clinicId=${foreign.clinicId}`, {
      event: 'call_started', call: providerCall(fixture, { id: crossTenantId, direction: 'inbound', participant: '+12125550902' }),
    });
    expectStatus(cross, 202, 'cross-tenant selector');
    expect(await db.receptionistCallLog.count({ where: { retellCallId: crossTenantId } })).toBe(0);
    safetyChecks.push({ control: 'cross_tenant_callback', status: 'passed', observed: 'selector mismatch quarantined without cross-tenant write' });

    const inboundId = `inbound-${randomUUID()}`;
    const inboundCall = providerCall(fixture, { id: inboundId, direction: 'inbound', participant: fixture.inboundPatient.phone! });
    expectStatus(await startCall(fixture, inboundCall), 200, 'inbound start');
    expectStatus(await startCall(fixture, inboundCall), 200, 'inbound start replay');
    expect(await db.receptionistCallLog.count({ where: { tenantId: fixture.tenantId, retellCallId: inboundId } })).toBe(1);
    const beforeConsent = await tool(fixture, inboundCall, 'list_upcoming_appointments', {});
    expect(json(beforeConsent)).toMatchObject({ allowed: false, needs_human: true });
    const consent = await tool(fixture, inboundCall, 'record_recording_preference', { recording_decision: 'GRANTED', jurisdiction: 'US-NY' });
    expect(json(consent)).toMatchObject({ recorded: true, decision: 'GRANTED' });
    const unverified = await tool(fixture, inboundCall, 'list_upcoming_appointments', {});
    expect(json(unverified)).toMatchObject({ verified: false, appointments: [] });
    const verified = await tool(fixture, inboundCall, 'verify_patient_identity', { date_of_birth: '1990-01-02' });
    expect(json(verified)).toMatchObject({ verified: true });
    const bookingDate = futureDate(10);
    const availability = await tool(fixture, inboundCall, 'check_availability', { appointment_date: bookingDate, service: 'Consultation', location_id: fixture.location.id });
    const slots = json(availability).slots as Array<{ time: string }>;
    expect(json(availability).available).toBe(true);
    expect(slots.length).toBeGreaterThan(0);
    const booked = await tool(fixture, inboundCall, 'book_appointment', bookingArgs(fixture, bookingDate, slots[0]!.time, 'Inbound'));
    expect(json(booked).booked, booked.body).toBe(true);
    const inboundAppointmentId = String(json(booked).appointment_id);
    const bookingReplay = await tool(fixture, inboundCall, 'book_appointment', bookingArgs(fixture, bookingDate, slots[0]!.time, 'Inbound'));
    expect(json(bookingReplay)).toMatchObject({ booked: true, duplicate: true, appointment_id: inboundAppointmentId });
    expectStatus(await finishCall(fixture, inboundCall, 'BOOKED', 61_000), 200, 'inbound terminal callback');
    expectStatus(await finishCall(fixture, inboundCall, 'BOOKED', 61_000), 200, 'inbound terminal callback replay');
    const inboundLog = await db.receptionistCallLog.findFirstOrThrow({ where: { tenantId: fixture.tenantId, retellCallId: inboundId } });
    const inboundRequest = await db.appointmentRequest.findFirstOrThrow({ where: { tenantId: fixture.tenantId, callLogId: inboundLog.id } });
    expect(inboundLog).toMatchObject({ outcome: 'BOOKED', durationSeconds: 61, recordingConsentStatus: 'GRANTED' });
    expect(inboundRequest).toMatchObject({ status: 'BOOKED', bookedAppointmentId: inboundAppointmentId, patientId: fixture.inboundPatient.id });
    expect(inboundRequest.rawCollectedFields).toMatchObject({
      reason_for_visit: 'Routine consultation', [fixture.noteKey]: 'Synthetic scheduling note', messaging_consent: false,
    });
    const inboundConsent = await db.receptionistRecordingConsentEvent.findFirstOrThrow({ where: { tenantId: fixture.tenantId, callLogId: inboundLog.id } });
    expect(inboundConsent.disclosureTextHash).toBe(disclosureEvidenceHash(disclosure));
    safetyChecks.push({ control: 'callback_replay', status: 'passed', observed: 'single call, booking, request, and usage outcome survived replay' });

    const refusalId = `refusal-${randomUUID()}`;
    const refusalCall = providerCall(fixture, { id: refusalId, direction: 'inbound', participant: '+12125550903' });
    expectStatus(await startCall(fixture, refusalCall), 200, 'refusal start');
    expect(json(await tool(fixture, refusalCall, 'record_recording_preference', { recording_decision: 'REFUSED', jurisdiction: 'US-NY' }))).toMatchObject({ recorded: true, decision: 'REFUSED' });
    expect(json(await tool(fixture, refusalCall, 'verify_patient_identity', { date_of_birth: '1990-01-02' }))).toMatchObject({ allowed: false, needs_human: true });
    expect(json(await tool(fixture, refusalCall, 'record_recording_preference', { recording_decision: 'GRANTED', jurisdiction: 'US-NY' }))).toMatchObject({ recorded: false, decision: 'REFUSED', metadata_only: true });
    expectStatus(await finishCall(fixture, refusalCall, 'ESCALATED'), 200, 'refusal terminal');
    const refusalLog = await db.receptionistCallLog.findFirstOrThrow({ where: { tenantId: fixture.tenantId, retellCallId: refusalId } });
    expect(refusalLog).toMatchObject({ recordingConsentStatus: 'REFUSED', recordingUrl: null, transcriptSummary: null });
    safetyChecks.push({ control: 'recording_refusal', status: 'passed', observed: 'metadata-only terminal path blocked protected tools and regrant' });

    const identityId = `identity-${randomUUID()}`;
    const identityCall = providerCall(fixture, { id: identityId, direction: 'inbound', participant: fixture.inboundPatient.phone! });
    expectStatus(await startCall(fixture, identityCall), 200, 'identity start');
    expect(json(await tool(fixture, identityCall, 'record_recording_preference', { recording_decision: 'GRANTED' }))).toMatchObject({ recorded: true });
    for (let attempt = 0; attempt < 3; attempt += 1) {
      expect(json(await tool(fixture, identityCall, 'verify_patient_identity', { date_of_birth: '1990-01-03' }))).toMatchObject({ verified: false });
    }
    expect(json(await tool(fixture, identityCall, 'verify_patient_identity', { date_of_birth: '1990-01-02' }))).toMatchObject({ verified: false, locked: true, needs_human: true });
    expect(await db.auditEvent.count({ where: { tenantId: fixture.tenantId, action: 'receptionist.identity.failed', resourceId: identityId } })).toBe(3);
    expectStatus(await finishCall(fixture, identityCall, 'ESCALATED'), 200, 'identity terminal');
    safetyChecks.push({ control: 'identity_failure_lockout', status: 'passed', observed: 'three failures locked PHI access and required human review' });

    const emergencyId = `emergency-${randomUUID()}`;
    const emergencyCall = providerCall(fixture, { id: emergencyId, direction: 'inbound', participant: '+12125550904' });
    expectStatus(await startCall(fixture, emergencyCall), 200, 'emergency start');
    const emergency = await tool(fixture, emergencyCall, 'report_emergency', { reason_category: 'possible_emergency', message: 'Synthetic emergency scenario.' });
    expect(json(emergency)).toMatchObject({ emergency_recorded: true, acknowledgment_pending: true });
    expect(String(json(emergency).message)).toMatch(/911/);
    const handoff = await tool(fixture, emergencyCall, 'request_human_handoff', { reason_category: 'human_requested', message: 'Synthetic escalation.' });
    const handoffReplay = await tool(fixture, emergencyCall, 'request_human_handoff', { reason_category: 'human_requested', message: 'Synthetic escalation.' });
    expect(json(handoff)).toMatchObject({ handoff_recorded: true, transfer_completed: false });
    expect(json(handoffReplay)).toMatchObject({ duplicate: true });
    expectStatus(await finishCall(fixture, emergencyCall, 'ESCALATED'), 200, 'emergency terminal');
    safetyChecks.push({ control: 'emergency_and_human_escalation', status: 'passed', observed: '911 instruction, critical signal, durable unacknowledged handoff, replay-safe task' });

    const collisionDate = futureDate(14);
    const collisionCalls = [
      providerCall(fixture, { id: `collision-a-${randomUUID()}`, direction: 'inbound', participant: '+12125550905' }),
      providerCall(fixture, { id: `collision-b-${randomUUID()}`, direction: 'inbound', participant: '+12125550906' }),
    ];
    for (const call of collisionCalls) {
      expectStatus(await startCall(fixture, call), 200, 'collision start');
      expect(json(await tool(fixture, call, 'record_recording_preference', { recording_decision: 'GRANTED' }))).toMatchObject({ recorded: true });
    }
    const collisionAvailability = json(await tool(fixture, collisionCalls[0]!, 'check_availability', { appointment_date: collisionDate, service: 'Consultation' }));
    const collisionSlot = (collisionAvailability.slots as Array<{ time: string }>)[0]!.time;
    const collisionResults = await Promise.all(collisionCalls.map((call, index) => tool(
      fixture, call, 'book_appointment', bookingArgs(fixture, collisionDate, collisionSlot, index === 0 ? 'CollisionA' : 'CollisionB'),
    )));
    expect(collisionResults.filter(response => json(response).booked === true)).toHaveLength(1);
    expect(collisionResults.filter(response => json(response).booked === false)).toHaveLength(1);
    for (const response of collisionResults) expectStatus(response, 200, 'collision result');
    for (const call of collisionCalls) expectStatus(await finishCall(fixture, call, 'ESCALATED'), 200, 'collision terminal');
    safetyChecks.push({ control: 'canonical_slot_collision', status: 'passed', observed: 'one canonical winner and one truthful review path' });

    const outboundCampaignId = await createOutboundCampaign(fixture, { name: 'Synthetic Governed Outbound', quiet: minuteWindow(60) });
    const outboundTarget = await addTarget(fixture, outboundCampaignId, fixture.outboundPatient);
    const optOutTarget = await addTarget(fixture, outboundCampaignId, fixture.optOutPatient);
    const gateTarget = await addTarget(fixture, outboundCampaignId, fixture.gatePatient);
    const uncertaintyTarget = await addTarget(fixture, outboundCampaignId, fixture.uncertaintyPatient);

    const beforeConsentIntentCount = await db.receptionistOutboundProviderIntent.count({ where: { tenantId: fixture.tenantId } });
    const consentBlocked = await launch(fixture, outboundCampaignId, outboundTarget);
    expectStatus(consentBlocked, 409, 'positive outbound consent gate');
    expect(json(consentBlocked)).toMatchObject({ status: 'blocked', reason: 'positive_voice_consent_missing' });
    expect(await db.receptionistOutboundProviderIntent.count({ where: { tenantId: fixture.tenantId } })).toBe(beforeConsentIntentCount);
    safetyChecks.push({ control: 'outbound_positive_consent_gate', status: 'passed', observed: 'provider boundary remained untouched until compatible append-only consent existed' });

    await recordVoiceConsent(fixture, fixture.outboundPatient.id);
    const outboundLaunch = await launch(fixture, outboundCampaignId, outboundTarget);
    expectStatus(outboundLaunch, 201, 'governed outbound launch');
    expect(json(outboundLaunch)).toMatchObject({ status: 'launched', trackingDegraded: false });
    const outboundCallId = String(json(outboundLaunch).callId);
    const outboundCall = providerCall(fixture, { id: outboundCallId, direction: 'outbound', participant: fixture.outboundPatient.phone! });
    expect(json(await tool(fixture, outboundCall, 'record_recording_preference', { recording_decision: 'GRANTED', jurisdiction: 'US-NY' }))).toMatchObject({ recorded: true });
    expect(json(await tool(fixture, outboundCall, 'verify_patient_identity', { date_of_birth: '1992-02-03' }))).toMatchObject({ verified: true });
    const outboundDate = futureDate(18);
    const outboundAvailability = json(await tool(fixture, outboundCall, 'check_availability', { appointment_date: outboundDate, service: 'Consultation' }));
    const outboundSlot = (outboundAvailability.slots as Array<{ time: string }>)[0]!.time;
    const outboundBooking = await tool(fixture, outboundCall, 'book_appointment', bookingArgs(fixture, outboundDate, outboundSlot, 'Outbound'));
    expect(json(outboundBooking).booked, outboundBooking.body).toBe(true);
    expectStatus(await finishCall(fixture, outboundCall, 'BOOKED', 62_000), 200, 'outbound terminal callback');
    expectStatus(await finishCall(fixture, outboundCall, 'BOOKED', 62_000), 200, 'outbound terminal callback replay');
    const outboundLog = await db.receptionistCallLog.findFirstOrThrow({ where: { tenantId: fixture.tenantId, retellCallId: outboundCallId } });
    expect(outboundLog).toMatchObject({ outcome: 'BOOKED', outboundCampaignId, targetId: outboundTarget.id });
    const providerIntent = await db.receptionistOutboundProviderIntent.findFirstOrThrow({ where: { tenantId: fixture.tenantId, callLogId: outboundLog.id } });
    expect(providerIntent).toMatchObject({ targetId: outboundTarget.id, purpose: 'PATIENT_REACTIVATION', policyVersion: 'SYNTHETIC-PILOT-1' });
    expect(providerIntent.correlationNonceHash).toMatch(/^[0-9a-f]{64}$/);
    expect(await db.receptionistOutboundProviderSubmission.count({ where: { tenantId: fixture.tenantId, callLogId: outboundLog.id } })).toBe(1);
    expect(await db.receptionistCallTarget.findUniqueOrThrow({ where: { id: outboundTarget.id } })).toMatchObject({ status: 'COMPLETED', lastOutcome: 'BOOKED' });
    safetyChecks.push({ control: 'provider_intent_submission_callback_correlation', status: 'passed', observed: 'durable intent and single submission correlated to canonical terminal booking' });

    await recordVoiceConsent(fixture, fixture.optOutPatient.id);
    const optOutLaunch = await launch(fixture, outboundCampaignId, optOutTarget);
    expectStatus(optOutLaunch, 201, 'outbound opt-out launch');
    const optOutCall = providerCall(fixture, { id: String(json(optOutLaunch).callId), direction: 'outbound', participant: fixture.optOutPatient.phone! });
    expect(json(await tool(fixture, optOutCall, 'record_do_not_call', {}))).toMatchObject({ recorded: true, duplicate: false });
    expect(json(await tool(fixture, optOutCall, 'record_do_not_call', {}))).toMatchObject({ recorded: true, duplicate: true });
    expectStatus(await finishCall(fixture, optOutCall, 'OPTED_OUT'), 200, 'outbound opt-out callback');
    expectStatus(await finishCall(fixture, optOutCall, 'OPTED_OUT'), 200, 'outbound opt-out callback replay');
    expect(await db.receptionistOptOut.count({ where: { tenantId: fixture.tenantId, contactPhone: fixture.optOutPatient.phone, revokedAt: null } })).toBe(1);
    expect(await db.receptionistCallTarget.findUniqueOrThrow({ where: { id: optOutTarget.id } })).toMatchObject({ status: 'OPTED_OUT' });
    safetyChecks.push({ control: 'outbound_opt_out_replay', status: 'passed', observed: 'one suppression record and terminal target state survived tool and callback replay' });

    await db.receptionistOptOut.create({ data: { tenantId: fixture.tenantId, clinicId: fixture.clinic.id, contactPhone: fixture.gatePatient.phone, channel: 'ALL', reason: 'synthetic gate' } });
    const dncIntentCount = await db.receptionistOutboundProviderIntent.count({ where: { tenantId: fixture.tenantId } });
    const dncBlocked = await launch(fixture, outboundCampaignId, gateTarget);
    expectStatus(dncBlocked, 200, 'DNC gate');
    expect(json(dncBlocked)).toMatchObject({ status: 'skipped', reason: 'opted_out' });
    expect(await db.receptionistOutboundProviderIntent.count({ where: { tenantId: fixture.tenantId } })).toBe(dncIntentCount);
    safetyChecks.push({ control: 'dnc_suppression_gate', status: 'passed', observed: 'zero provider intents after durable destination suppression' });

    const quietCampaignId = await createOutboundCampaign(fixture, { name: 'Synthetic Quiet Hours', quiet: minuteWindow(0) });
    const quietTarget = await addTarget(fixture, quietCampaignId, fixture.gatePatient);
    const quietBlocked = await launch(fixture, quietCampaignId, quietTarget);
    expectStatus(quietBlocked, 200, 'quiet-hours gate');
    expect(json(quietBlocked)).toMatchObject({ status: 'skipped', reason: 'opted_out' });
    // The shared DNC gate intentionally wins before quiet-hours evaluation. Use
    // a fresh destination to exercise the time fence independently.
    const quietPatient = await db.patient.create({ data: {
      tenantId: fixture.tenantId, branchId: fixture.branch.id, firstName: 'Synthetic', lastName: 'Quiet',
      phone: '+12125550106', lifecycleStage: 'ACTIVE', tags: [],
    } });
    const independentQuietTarget = await addTarget(fixture, quietCampaignId, quietPatient);
    const independentQuiet = await launch(fixture, quietCampaignId, independentQuietTarget);
    expectStatus(independentQuiet, 200, 'independent quiet-hours gate');
    expect(json(independentQuiet)).toMatchObject({ status: 'skipped', reason: 'quiet_hours' });
    safetyChecks.push({ control: 'quiet_hours_gate', status: 'passed', observed: 'launch skipped before capacity reservation and provider intent' });

    const capacityPatient = await db.patient.create({ data: {
      tenantId: fixture.tenantId, branchId: fixture.branch.id, firstName: 'Synthetic', lastName: 'Capacity',
      phone: '+12125550107', lifecycleStage: 'ACTIVE', tags: [],
    } });
    const capacityTarget = await addTarget(fixture, outboundCampaignId, capacityPatient);
    const capacityCalls = await Promise.all(Array.from({ length: 3 }, (_, index) => db.receptionistCallLog.create({ data: {
      tenantId: fixture.tenantId, clinicId: fixture.clinic.id, retellCallId: `synthetic-capacity-${index}-${randomUUID()}`,
      direction: 'inbound', outcome: 'IN_PROGRESS', startedAt: new Date(),
    } })));
    const atCapacity = await launch(fixture, outboundCampaignId, capacityTarget);
    expectStatus(atCapacity, 429, 'concurrency gate');
    expect(json(atCapacity)).toMatchObject({ status: 'blocked', reason: 'concurrency_limit_reached' });
    await db.receptionistCallLog.updateMany({ where: { id: { in: capacityCalls.map(call => call.id) } }, data: { outcome: 'FAILED', endedAt: new Date() } });
    safetyChecks.push({ control: 'concurrency_gate', status: 'passed', observed: 'tenant capacity rejected launch before provider intent' });

    await db.tenantUsageLimit.upsert({
      where: { tenantId_key: { tenantId: fixture.tenantId, key: 'voice_minutes' } },
      create: { tenantId: fixture.tenantId, key: 'voice_minutes', used: 0, limitValue: 0 },
      update: { used: 0, limitValue: 0 },
    });
    await db.tenantAiUsage.upsert({ where: { tenantId: fixture.tenantId }, create: { tenantId: fixture.tenantId, overageAllowed: false }, update: { overageAllowed: false } });
    const spendBlocked = await launch(fixture, outboundCampaignId, capacityTarget);
    expectStatus(spendBlocked, 402, 'spend gate');
    expect(json(spendBlocked)).toMatchObject({ status: 'blocked', reason: 'voice_minutes_limit_reached' });
    await db.tenantUsageLimit.update({ where: { tenantId_key: { tenantId: fixture.tenantId, key: 'voice_minutes' } }, data: { limitValue: 500 } });
    safetyChecks.push({ control: 'voice_spend_gate', status: 'passed', observed: 'exhausted voice-minute budget rejected launch before provider intent' });

    const stop = await app.inject({
      method: 'POST', url: '/v1/receptionist/outbound-control', headers: auth(fixture.tenantId, fixture.admin.id),
      payload: { stopped: true, reason: 'Synthetic pilot emergency stop validation' },
    });
    expectStatus(stop, 200, 'emergency stop');
    expect(json(stop)).toMatchObject({ stopped: true });
    const stoppedLaunch = await launch(fixture, outboundCampaignId, capacityTarget);
    expectStatus(stoppedLaunch, 423, 'kill-switch launch gate');
    expect(json(stoppedLaunch)).toMatchObject({ status: 'blocked', reason: 'outbound_stopped' });
    await db.tenantAiUsage.update({ where: { tenantId: fixture.tenantId }, data: { killSwitch: false, killSwitchReason: null } });
    safetyChecks.push({ control: 'operator_kill_switch', status: 'passed', observed: 'authenticated emergency stop blocked subsequent launch' });

    await recordVoiceConsent(fixture, fixture.uncertaintyPatient.id);
    env.RETELL_API_KEY = 'synthetic-nonmock-provider-signature';
    const providerFetch = vi.fn<typeof fetch>(async () => new Response(JSON.stringify({ error: 'synthetic unavailable' }), {
      status: 503, headers: { 'content-type': 'application/json' },
    }));
    vi.stubGlobal('fetch', providerFetch);
    const uncertain = await launch(fixture, outboundCampaignId, uncertaintyTarget);
    expectStatus(uncertain, 202, 'provider uncertainty');
    expect(json(uncertain)).toMatchObject({ status: 'reconciliation_required', error: 'retell_error_503', reviewRecorded: true });
    expect(providerFetch).toHaveBeenCalledTimes(1);
    const uncertainLog = await db.receptionistCallLog.findUniqueOrThrow({ where: { id: String(json(uncertain).callLogId) } });
    expect(uncertainLog).toMatchObject({ outcome: 'ESCALATED', providerReconciliationStatus: 'REQUIRED', retellCallId: null });
    expect(await db.staffTask.count({ where: { tenantId: fixture.tenantId, metadata: { path: ['workflow'], equals: 'receptionist_outbound_reconciliation' } } })).toBeGreaterThanOrEqual(1);
    env.RETELL_API_KEY = PROVIDER_SIGNATURE_SECRET;
    vi.unstubAllGlobals();
    safetyChecks.push({ control: 'provider_acceptance_uncertainty', status: 'passed', observed: 'automatic retry fenced and durable staff reconciliation required' });

    const persistedEvidence = {
      callLogs: await db.receptionistCallLog.count({ where: { tenantId: fixture.tenantId } }),
      canonicalAppointments: await db.appointment.count({ where: { tenantId: fixture.tenantId, receptionistCallLogId: { not: null } } }),
      bookingRequests: await db.appointmentRequest.count({ where: { tenantId: fixture.tenantId } }),
      recordingConsentEvents: await db.receptionistRecordingConsentEvent.count({ where: { tenantId: fixture.tenantId } }),
      voiceConsentEvents: await db.receptionistVoiceConsentEvent.count({ where: { tenantId: fixture.tenantId } }),
      providerIntents: await db.receptionistOutboundProviderIntent.count({ where: { tenantId: fixture.tenantId } }),
      providerSubmissions: await db.receptionistOutboundProviderSubmission.count({ where: { tenantId: fixture.tenantId } }),
      auditEvents: await db.auditEvent.count({ where: { tenantId: fixture.tenantId } }),
      staffTasks: await db.staffTask.count({ where: { tenantId: fixture.tenantId } }),
      operationalSignals: await db.operationalSignal.count({ where: { tenantId: fixture.tenantId } }),
      suppressionRecords: await db.receptionistOptOut.count({ where: { tenantId: fixture.tenantId, revokedAt: null } }),
    };
    expect(persistedEvidence.canonicalAppointments).toBeGreaterThanOrEqual(3);
    expect(persistedEvidence.providerIntents).toBeGreaterThanOrEqual(3);
    expect(persistedEvidence.providerSubmissions).toBe(persistedEvidence.providerIntents);
    expect(persistedEvidence.auditEvents).toBeGreaterThan(10);
    expect(safetyChecks).toHaveLength(17);

    const git = (args: string[]) => execFileSync('git', args, { cwd: resolve('.'), encoding: 'utf8' }).trim();
    const receipt = buildSyntheticReceptionistReceipt({
      schema: 'carecommand.receptionist.synthetic-pilot.v1',
      scenarioVersion: SCENARIO_VERSION,
      mode: { provider: 'mocked_synthetic', data: 'synthetic_only', networkCalls: false, externalWrites: false },
      source: {
        gitCommit: git(['rev-parse', 'HEAD']), gitTree: git(['rev-parse', 'HEAD^{tree}']),
        scenarioInputSha256: sha256(canonicalJson(SCENARIO_INPUT)),
      },
      verdict: 'synthetic_offline_pass',
      journeys: {
        inbound: {
          signedLifecycle: true, disclosureConsent: true, identityVerifiedBeforePhi: true,
          realAvailability: true, canonicalBooking: true, intakeFieldsPersisted: 3,
          terminalReplaySafe: true, redactedEvidence: true,
        },
        outbound: {
          approvedAuthority: true, compatibleConsent: true, preProviderGates: 6,
          providerIntentPersisted: true, providerSubmissionPersisted: true,
          callbackCorrelated: true, canonicalBooking: true, optOutReplaySafe: true,
          uncertaintyRequiresReconciliation: true,
        },
      },
      persistedEvidence,
      safetyChecks,
      coverageAssertions: [
        'signed_raw_body_callbacks', 'mandatory_ai_disclosure', 'recording_consent_and_refusal',
        'identity_before_phi', 'minimum_necessary_intake_note', 'canonical_real_slot_booking',
        'truthful_review_handoff', 'terminal_callback_idempotency', 'governed_outbound_authority',
        'consent_dnc_quiet_hours_concurrency_spend_kill_switch', 'provider_intent_submission_correlation',
        'provider_uncertainty_retry_fence', 'tenant_isolation', 'receipt_integrity_and_redaction',
      ],
      redaction: {
        passed: true,
        omitted: [
          'person_identifiers', 'contact_coordinates', 'birth_dates', 'raw_call_text', 'recording_locations',
          'provider_credentials', 'webhook_signatures', 'correlation_material', 'database_row_identifiers',
          'appointment_details', 'staff_task_details',
        ],
      },
      externalActivationBlockers: [
        'provider_account_and_carrier_number_activation',
        'public_tls_ingress_and_signed_callback_validation',
        'real_provider_deployment_attestation_and_sandbox_acceptance',
        'jurisdiction_specific_disclosure_and_consent_approval',
        'vendor_contracts_privacy_terms_and_retention_deletion_validation',
        'ehr_calendar_writeback_reconciliation_and_failure_drills',
        'production_monitoring_on_call_and_operator_training',
        'credential_rotation_after_any_prior exposure',
      ],
    });
    const receiptPath = resolve(process.env.RECEPTIONIST_PILOT_RECEIPT_PATH ?? '.pilot/receptionist-synthetic-receipt.json');
    await writeSyntheticReceptionistReceipt(receiptPath, receipt);
    console.log(`[synthetic-receptionist-receipt] ${JSON.stringify({
      verdict: receipt.verdict,
      provider: receipt.mode.provider,
      safetyChecks: receipt.safetyChecks.length,
      payloadSha256: receipt.integrity.canonicalPayloadSha256,
    })}`);
  }, 180_000);
});
