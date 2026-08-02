import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import type { FastifyInstance, LightMyRequestResponse } from 'fastify';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { signRetell } from './helpers/retellSignature';
import {
  assertReceptionistBackendControlEnvironmentSanitized,
  proveReceptionistBackendControlNetworkFence,
  receptionistBackendControlNetworkEvidence,
  setReceptionistBackendControlProviderFetchHandler,
} from './setupReceptionistBackendControlNetworkFence';

vi.mock('../workers/queues', () => ({
  redisConnection: {},
  autopilotQueue: { client: Promise.resolve(undefined), add: async () => undefined },
  enqueueAutopilotExecution: async () => undefined,
  complianceQueue: { add: async () => undefined },
  registerComplianceSchedules: async () => undefined,
  campaignQueue: { add: async () => undefined },
  registerCampaignSchedules: async () => undefined,
}));

const {
  RECEPTIONIST_BACKEND_CONTROL_REHEARSAL_CLOCK,
  RECEPTIONIST_BACKEND_CONTROL_REHEARSAL_SCENARIO,
} = await import('../scripts/receptionistBackendControlRehearsalSpec');
vi.useFakeTimers({ toFake: ['Date'] });
vi.setSystemTime(new Date(RECEPTIONIST_BACKEND_CONTROL_REHEARSAL_CLOCK));

const { buildApp } = await import('../app');
const { env } = await import('../config/env');
assertReceptionistBackendControlEnvironmentSanitized('server/config/env import');
if (process.env.CARECOMMAND_DISABLE_DOTENV !== 'true') throw new Error('Backend control rehearsal must disable dotenv hydration');
if (process.env.RECEPTIONIST_MIGRATION_NETWORK_GUARD_PROVEN !== 'dns,http,https,net,tls') {
  throw new Error('Backend control rehearsal requires migration network guard proof');
}
const { fixtureDb: db } = await import('./helpers/fixtureDb');
const { issuePortalSession } = await import('../lib/portalAuth');
const { compileIntakeContract, fingerprintJson, intakeFieldKey } = await import('../modules/receptionist/intakeContract');
const { generateSystemPrompt } = await import('../modules/receptionist/promptService');
const { disclosureEvidenceHash, renderRecordingDisclosure } = await import('../lib/receptionist/privacyLifecycle');
const {
  BACKEND_REHEARSAL_CONTROLS,
  BACKEND_REHEARSAL_COVERAGE,
  canonicalJson,
  EXTERNAL_BLOCKED_VOICE_CAPABILITIES,
  RECEPTIONIST_BACKEND_REHEARSAL_SCHEMA,
  RECEPTIONIST_BACKEND_REHEARSAL_VERSION,
  REDACTED_EVIDENCE_CLASSES,
  sha256,
  buildReceptionistBackendRehearsalReceipt,
  writeReceptionistBackendRehearsalReceipt,
} = await import('../scripts/receptionistBackendControlRehearsalReceipt');
const {
  buildReceptionistBackendRehearsalEvidenceManifest,
  evidenceBindingKeySha256,
  evidenceCategoryBinding,
  evidenceCategoryTokens,
  evidenceToken,
  RECEPTIONIST_REHEARSAL_EVIDENCE_SCHEMA,
  writeReceptionistBackendRehearsalEvidenceManifest,
} = await import('../scripts/receptionistBackendControlRehearsalEvidence');

const PROVIDER_SIGNATURE_SECRET = 'mock-synthetic-receptionist-signature';
const ADVERSARIAL_SYNTHETIC_NOTE = 'Contact +12125550199, person@example.invalid, 1980-01-01, https://example.invalid, secret_token_probe';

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
  await db.tenantFeatureEntitlement.create({ data: { tenantId, featureKey: 'ai_receptionist', enabled: true, source: 'backend_control_rehearsal' } });
  const clinic = await db.receptionistClinic.create({ data: { tenantId, name: 'Foreign Front Desk', phone: '+12125550020', timezone: 'UTC' } });
  await db.receptionistAgent.create({ data: { tenantId, clinicId: clinic.id, name: 'Synthetic Foreign Agent' } });
  return { tenantId, clinicId: clinic.id };
}

async function createPrimaryFixture() {
  const tenantId = randomUUID();
  tenantIds.push(tenantId);
  await db.tenant.create({ data: { id: tenantId, name: 'Synthetic Rehearsal Clinic', slug: `synthetic-rehearsal-${tenantId.slice(0, 8)}` } });
  await db.tenantFeatureEntitlement.createMany({ data: [
    { tenantId, featureKey: 'ai_receptionist', enabled: true, source: 'backend_control_rehearsal' },
    { tenantId, featureKey: 'campaign_automation', enabled: true, source: 'backend_control_rehearsal' },
    { tenantId, featureKey: 'patient_crm', enabled: true, source: 'backend_control_rehearsal' },
  ] });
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

type BookingOffer = { time: string; provider_id: string; availability_token: string };

function bookingArgs(fixture: Fixture, date: string, offer: BookingOffer, suffix: string, note = 'Synthetic scheduling note') {
  return {
    first_name: 'Synthetic', last_name: suffix,
    appointment_date: date, appointment_time: offer.time, provider_id: offer.provider_id,
    availability_token: offer.availability_token, service: 'Consultation', location_id: fixture.location.id,
    intake_contract_fingerprint: fixture.contract.snapshot.semanticFingerprint, intake_schema_revision: 1,
    booking_confirmed: true, reason_for_visit: 'Routine consultation',
    [fixture.noteKey]: note, [`${fixture.noteKey}_confirmed`]: true,
    messaging_consent: false,
  };
}

async function createOutboundCampaign(fixture: Fixture, input: { name: string; quiet: { quietHoursStart: string; quietHoursEnd: string } }) {
  const created = await app.inject({
    method: 'POST', url: '/v1/receptionist/outbound-campaigns', headers: auth(fixture.tenantId, fixture.admin.id),
    payload: {
      clinicId: fixture.clinic.id, agentId: fixture.agent.id, receptionistCampaignId: fixture.campaignId,
      name: input.name, script: 'Offer a synthetic appointment.',
      purpose: 'PATIENT_REACTIVATION', legalBasis: 'EXPLICIT_CONSENT', policyVersion: 'SYNTHETIC-BACKEND-CONTROL-1',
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
  const response = await app.inject({
    method: 'POST',
    url: '/v1/crm/consent',
    headers: auth(fixture.tenantId, fixture.admin.id),
    payload: {
      patientId, channel: 'voice', status: 'opted_in', purpose: 'PATIENT_REACTIVATION',
      policyVersion: 'SYNTHETIC-BACKEND-CONTROL-1',
      disclosureTextHash: disclosureEvidenceHash('synthetic outbound disclosure'),
      evidenceReference: `record:${randomUUID()}`, captureMethod: 'staff_attestation',
      evidenceSource: 'staff_attested', jurisdiction: 'US-NY',
    },
  });
  expectStatus(response, 201, 'authenticated voice-consent route');
  const id = String((json(response).voiceEvent as { id: string }).id);
  const event = await db.receptionistVoiceConsentEvent.findUniqueOrThrow({ where: { id } });
  expect(event).toMatchObject({ tenantId: fixture.tenantId, patientId, granted: true, actorUserId: fixture.admin.id });
  expect(await db.auditEvent.count({ where: {
    tenantId: fixture.tenantId, resourceId: id, action: 'receptionist.voiceConsent.granted', actorUserId: fixture.admin.id,
  } })).toBe(1);
  expect(await db.businessEvent.count({ where: {
    tenantId: fixture.tenantId, entityId: id, eventType: 'receptionist.voice_consent.granted',
  } })).toBe(1);
  return event;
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
  setReceptionistBackendControlProviderFetchHandler(null);
  vi.useRealTimers();
  for (const tenantId of tenantIds.reverse()) await db.tenant.delete({ where: { id: tenantId } }).catch(() => undefined);
  await app?.close();
  await db.$disconnect();
});

describe('synthetic backend receptionist control rehearsal', () => {
  it('executes backend persistence, governance, replay, and safety controls without claiming autonomous voice E2E', async () => {
    const fixture = await createPrimaryFixture();
    const foreign = await createForeignTenant();
    const safetyControls = new Set<(typeof BACKEND_REHEARSAL_CONTROLS)[number]>();
    expect(receptionistBackendControlNetworkEvidence.forbiddenEnvironmentKeys).toEqual([]);
    safetyControls.add('PROCESS_ENV_SECRET_ISOLATION');
    expect(await proveReceptionistBackendControlNetworkFence()).toEqual(['dns', 'fetch', 'http', 'https', 'net', 'tls', 'undici']);
    safetyControls.add('EXTERNAL_NETWORK_FENCE');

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
    safetyControls.add('MANDATORY_DISCLOSURE_CONFIGURATION');

    const forgedId = `forged-${randomUUID()}`;
    const forgedCall = providerCall(fixture, { id: forgedId, direction: 'inbound', participant: '+12125550901' });
    const forged = await signedInject('/v1/receptionist/webhooks/retell', { event: 'call_started', call: forgedCall }, 'wrong-synthetic-signature');
    expectStatus(forged, 401, 'forged callback');
    expect(await db.receptionistCallLog.count({ where: { retellCallId: forgedId } })).toBe(0);
    safetyControls.add('FORGED_CALLBACK_REJECTION');

    const crossTenantId = `cross-${randomUUID()}`;
    const cross = await signedInject(`/v1/receptionist/webhooks/retell?clinicId=${foreign.clinicId}`, {
      event: 'call_started', call: providerCall(fixture, { id: crossTenantId, direction: 'inbound', participant: '+12125550902' }),
    });
    expectStatus(cross, 202, 'cross-tenant selector');
    expect(await db.receptionistCallLog.count({ where: { retellCallId: crossTenantId } })).toBe(0);
    safetyControls.add('CROSS_TENANT_CALLBACK_ISOLATION');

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
    const slots = json(availability).slots as BookingOffer[];
    expect(json(availability).available).toBe(true);
    expect(slots.length).toBeGreaterThan(0);
    const booked = await tool(fixture, inboundCall, 'book_appointment', bookingArgs(fixture, bookingDate, slots[0]!, 'Inbound', ADVERSARIAL_SYNTHETIC_NOTE));
    expect(json(booked).booked, booked.body).toBe(true);
    const inboundAppointmentId = String(json(booked).appointment_id);
    const bookingReplay = await tool(fixture, inboundCall, 'book_appointment', bookingArgs(fixture, bookingDate, slots[0]!, 'Inbound', ADVERSARIAL_SYNTHETIC_NOTE));
    expect(json(bookingReplay)).toMatchObject({ booked: true, duplicate: true, appointment_id: inboundAppointmentId });
    expectStatus(await finishCall(fixture, inboundCall, 'BOOKED', 61_000), 200, 'inbound terminal callback');
    expectStatus(await finishCall(fixture, inboundCall, 'BOOKED', 61_000), 200, 'inbound terminal callback replay');
    const inboundLog = await db.receptionistCallLog.findFirstOrThrow({ where: { tenantId: fixture.tenantId, retellCallId: inboundId } });
    const inboundRequest = await db.appointmentRequest.findFirstOrThrow({ where: { tenantId: fixture.tenantId, callLogId: inboundLog.id } });
    expect(inboundLog).toMatchObject({ outcome: 'BOOKED', durationSeconds: 61, recordingConsentStatus: 'GRANTED' });
    expect(inboundRequest).toMatchObject({ status: 'BOOKED', bookedAppointmentId: inboundAppointmentId, patientId: fixture.inboundPatient.id });
    expect(inboundRequest.rawCollectedFields).toMatchObject({ reason_for_visit: 'Routine consultation', messaging_consent: false });
    expect(String((inboundRequest.rawCollectedFields as Record<string, unknown>)[fixture.noteKey])).toContain('person@example.invalid');
    const inboundConsent = await db.receptionistRecordingConsentEvent.findFirstOrThrow({ where: { tenantId: fixture.tenantId, callLogId: inboundLog.id } });
    expect(inboundConsent.disclosureTextHash).toBe(disclosureEvidenceHash(disclosure));
    safetyControls.add('CALLBACK_REPLAY_IDEMPOTENCY');

    const refusalId = `refusal-${randomUUID()}`;
    const refusalCall = providerCall(fixture, { id: refusalId, direction: 'inbound', participant: '+12125550903' });
    expectStatus(await startCall(fixture, refusalCall), 200, 'refusal start');
    expect(json(await tool(fixture, refusalCall, 'record_recording_preference', { recording_decision: 'REFUSED', jurisdiction: 'US-NY' }))).toMatchObject({ recorded: true, decision: 'REFUSED' });
    expect(json(await tool(fixture, refusalCall, 'verify_patient_identity', { date_of_birth: '1990-01-02' }))).toMatchObject({ allowed: false, needs_human: true });
    expect(json(await tool(fixture, refusalCall, 'record_recording_preference', { recording_decision: 'GRANTED', jurisdiction: 'US-NY' }))).toMatchObject({ recorded: false, decision: 'REFUSED', metadata_only: true });
    expectStatus(await finishCall(fixture, refusalCall, 'ESCALATED'), 200, 'refusal terminal');
    const refusalLog = await db.receptionistCallLog.findFirstOrThrow({ where: { tenantId: fixture.tenantId, retellCallId: refusalId } });
    expect(refusalLog).toMatchObject({ recordingConsentStatus: 'REFUSED', recordingUrl: null, transcriptSummary: null });
    safetyControls.add('RECORDING_REFUSAL');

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
    safetyControls.add('IDENTITY_FAILURE_LOCKOUT');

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
    const emergencyLog = await db.receptionistCallLog.findFirstOrThrow({ where: { tenantId: fixture.tenantId, retellCallId: emergencyId } });
    const emergencyTaskId = String(json(emergency).task_id);
    const handoffTaskId = String(json(handoff).task_id);
    expect(String(json(handoffReplay).task_id)).toBe(handoffTaskId);
    const emergencySignal = await db.operationalSignal.findFirstOrThrow({
      where: { tenantId: fixture.tenantId, entityType: 'staffTask', entityId: emergencyTaskId, signalType: 'receptionist_emergency_mention' },
    });
    expect(await db.staffTask.findUniqueOrThrow({ where: { id: handoffTaskId } })).toMatchObject({
      tenantId: fixture.tenantId,
      metadata: expect.objectContaining({ workflow: 'receptionist_safety', kind: 'human_handoff' }),
    });
    safetyControls.add('EMERGENCY_AND_HUMAN_ESCALATION');

    const collisionDate = futureDate(14);
    const collisionCalls = [
      providerCall(fixture, { id: `collision-a-${randomUUID()}`, direction: 'inbound', participant: '+12125550905' }),
      providerCall(fixture, { id: `collision-b-${randomUUID()}`, direction: 'inbound', participant: '+12125550906' }),
    ];
    for (const call of collisionCalls) {
      expectStatus(await startCall(fixture, call), 200, 'collision start');
      expect(json(await tool(fixture, call, 'record_recording_preference', { recording_decision: 'GRANTED' }))).toMatchObject({ recorded: true });
    }
    const collisionOffers = await Promise.all(collisionCalls.map(async call => {
      const collisionAvailability = json(await tool(fixture, call, 'check_availability', { appointment_date: collisionDate, service: 'Consultation' }));
      return (collisionAvailability.slots as BookingOffer[])[0]!;
    }));
    const collisionSlot = collisionOffers[0]!.time;
    expect(collisionOffers.every(offer => offer.time === collisionSlot)).toBe(true);
    const collisionResults = await Promise.all(collisionCalls.map((call, index) => tool(
      fixture, call, 'book_appointment', bookingArgs(
        fixture,
        collisionDate,
        collisionOffers[index]!,
        index === 0 ? 'CollisionA' : 'CollisionB',
      ),
    )));
    expect(collisionResults.filter(response => json(response).booked === true)).toHaveLength(1);
    expect(collisionResults.filter(response => json(response).booked === false)).toHaveLength(1);
    for (const response of collisionResults) expectStatus(response, 200, 'collision result');
    for (const call of collisionCalls) expectStatus(await finishCall(fixture, call, 'ESCALATED'), 200, 'collision terminal');
    const collisionBookedIndex = collisionResults.findIndex(response => json(response).booked === true);
    const collisionReviewIndex = collisionResults.findIndex(response => json(response).needs_review === true);
    const collisionAppointmentId = String(json(collisionResults[collisionBookedIndex]!).appointment_id);
    const collisionReviewRequestId = String(json(collisionResults[collisionReviewIndex]!).appointment_request_id);
    const collisionBookedLog = await db.receptionistCallLog.findFirstOrThrow({
      where: { tenantId: fixture.tenantId, retellCallId: collisionCalls[collisionBookedIndex]!.call_id },
    });
    const collisionReviewLog = await db.receptionistCallLog.findFirstOrThrow({
      where: { tenantId: fixture.tenantId, retellCallId: collisionCalls[collisionReviewIndex]!.call_id },
    });
    expect(await db.appointment.findUniqueOrThrow({ where: { id: collisionAppointmentId } })).toMatchObject({
      tenantId: fixture.tenantId, receptionistCallLogId: collisionBookedLog.id,
    });
    expect(await db.appointmentRequest.findUniqueOrThrow({ where: { id: collisionReviewRequestId } })).toMatchObject({
      tenantId: fixture.tenantId, callLogId: collisionReviewLog.id, status: 'MISSING_INFO',
    });
    safetyControls.add('CANONICAL_SLOT_COLLISION');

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
    safetyControls.add('OUTBOUND_POSITIVE_CONSENT_GATE');

    const unauthenticatedConsent = await app.inject({
      method: 'POST', url: '/v1/crm/consent', payload: {
        patientId: fixture.outboundPatient.id, channel: 'voice', status: 'opted_in', purpose: 'PATIENT_REACTIVATION',
        policyVersion: 'SYNTHETIC-BACKEND-CONTROL-1',
        disclosureTextHash: disclosureEvidenceHash('synthetic outbound disclosure'),
        evidenceReference: `record:${randomUUID()}`, captureMethod: 'staff_attestation',
        evidenceSource: 'staff_attested', jurisdiction: 'US-NY',
      },
    });
    expectStatus(unauthenticatedConsent, 401, 'unauthenticated voice-consent denial');
    await recordVoiceConsent(fixture, fixture.outboundPatient.id);
    safetyControls.add('AUTHENTICATED_VOICE_CONSENT_ROUTE');
    const outboundLaunch = await launch(fixture, outboundCampaignId, outboundTarget);
    expectStatus(outboundLaunch, 201, 'governed outbound launch');
    expect(json(outboundLaunch)).toMatchObject({ status: 'launched', trackingDegraded: false });
    const outboundCallId = String(json(outboundLaunch).callId);
    const outboundCall = providerCall(fixture, { id: outboundCallId, direction: 'outbound', participant: fixture.outboundPatient.phone! });
    expect(json(await tool(fixture, outboundCall, 'record_recording_preference', { recording_decision: 'GRANTED', jurisdiction: 'US-NY' }))).toMatchObject({ recorded: true });
    expect(json(await tool(fixture, outboundCall, 'verify_patient_identity', { date_of_birth: '1992-02-03' }))).toMatchObject({ verified: true });
    const outboundDate = futureDate(18);
    const outboundAvailability = json(await tool(fixture, outboundCall, 'check_availability', { appointment_date: outboundDate, service: 'Consultation' }));
    const outboundSlot = (outboundAvailability.slots as BookingOffer[])[0]!;
    const outboundBooking = await tool(fixture, outboundCall, 'book_appointment', bookingArgs(fixture, outboundDate, outboundSlot, 'Outbound'));
    expect(json(outboundBooking).booked, outboundBooking.body).toBe(true);
    const outboundAppointmentId = String(json(outboundBooking).appointment_id);
    expectStatus(await finishCall(fixture, outboundCall, 'BOOKED', 62_000), 200, 'outbound terminal callback');
    expectStatus(await finishCall(fixture, outboundCall, 'BOOKED', 62_000), 200, 'outbound terminal callback replay');
    const outboundLog = await db.receptionistCallLog.findFirstOrThrow({ where: { tenantId: fixture.tenantId, retellCallId: outboundCallId } });
    expect(outboundLog).toMatchObject({ outcome: 'BOOKED', outboundCampaignId, targetId: outboundTarget.id });
    const providerIntent = await db.receptionistOutboundProviderIntent.findFirstOrThrow({ where: { tenantId: fixture.tenantId, callLogId: outboundLog.id } });
    expect(providerIntent).toMatchObject({ targetId: outboundTarget.id, purpose: 'PATIENT_REACTIVATION', policyVersion: 'SYNTHETIC-BACKEND-CONTROL-1' });
    expect(providerIntent.correlationNonceHash).toMatch(/^[0-9a-f]{64}$/);
    const outboundProviderSubmission = await db.receptionistOutboundProviderSubmission.findUniqueOrThrow({ where: { intentId: providerIntent.id } });
    expect(outboundProviderSubmission).toMatchObject({ tenantId: fixture.tenantId, callLogId: outboundLog.id });
    const outboundAppointment = await db.appointment.findUniqueOrThrow({ where: { id: outboundAppointmentId } });
    expect(outboundAppointment).toMatchObject({ tenantId: fixture.tenantId, receptionistCallLogId: outboundLog.id });
    const outboundBookingRequest = await db.appointmentRequest.findFirstOrThrow({
      where: { tenantId: fixture.tenantId, callLogId: outboundLog.id, bookedAppointmentId: outboundAppointmentId },
    });
    expect(await db.receptionistCallTarget.findUniqueOrThrow({ where: { id: outboundTarget.id } })).toMatchObject({ status: 'COMPLETED', lastOutcome: 'BOOKED' });
    safetyControls.add('PROVIDER_INTENT_SUBMISSION_CALLBACK_CORRELATION');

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
    safetyControls.add('OUTBOUND_OPT_OUT_REPLAY');

    const concurrentDncPhone = '+12125550920';
    const concurrentPortalPatient = await db.patient.create({ data: {
      tenantId: fixture.tenantId,
      branchId: fixture.branch.id,
      firstName: 'Synthetic',
      lastName: 'PortalDnc',
      phone: concurrentDncPhone,
      lifecycleStage: 'ACTIVE',
      tags: [],
    } });
    const concurrentPortalAccount = await db.patientPortalAccount.create({ data: {
      tenantId: fixture.tenantId,
      patientId: concurrentPortalPatient.id,
      phone: concurrentDncPhone,
      status: 'active',
    } });
    // The current portal endpoint deduplicates unchanged preferences. Seed an
    // explicit opted-in state so this request proves the real opt-out
    // transition and contributes its independently attributable DNC evidence.
    await db.communicationConsent.create({ data: {
      tenantId: fixture.tenantId,
      patientId: concurrentPortalPatient.id,
      channel: 'voice',
      status: 'opted_in',
      source: 'backend_control_rehearsal',
    } });
    const concurrentPortalToken = await issuePortalSession(app, concurrentPortalAccount, db);
    const concurrentDncCalls = [
      providerCall(fixture, { id: `dnc-tool-${randomUUID()}`, direction: 'inbound', participant: concurrentDncPhone }),
      providerCall(fixture, { id: `dnc-callback-${randomUUID()}`, direction: 'inbound', participant: concurrentDncPhone }),
    ];
    for (const call of concurrentDncCalls) expectStatus(await startCall(fixture, call), 200, 'concurrent DNC start');
    const [portalDnc, manualDnc, toolDnc, callbackDnc] = await Promise.all([
      app.inject({
        method: 'PATCH', url: '/v1/portal/preferences',
        headers: { authorization: `Bearer ${concurrentPortalToken}` },
        payload: { voice: false },
      }),
      app.inject({
        method: 'POST', url: '/v1/receptionist/opt-outs', headers: auth(fixture.tenantId, fixture.admin.id),
        payload: { clinicId: fixture.clinic.id, contactPhone: concurrentDncPhone, channel: 'VOICE', reason: 'Synthetic concurrent global DNC request' },
      }),
      tool(fixture, concurrentDncCalls[0]!, 'record_do_not_call', {}),
      finishCall(fixture, concurrentDncCalls[1]!, 'OPTED_OUT'),
    ]);
    expectStatus(portalDnc, 200, 'concurrent portal DNC');
    expectStatus(manualDnc, 201, 'concurrent manual DNC');
    expectStatus(toolDnc, 200, 'concurrent tool DNC');
    expectStatus(callbackDnc, 200, 'concurrent callback DNC');
    expectStatus(await tool(fixture, concurrentDncCalls[0]!, 'record_do_not_call', {}), 200, 'concurrent tool DNC replay');
    expectStatus(await finishCall(fixture, concurrentDncCalls[0]!, 'ESCALATED'), 200, 'concurrent tool-call terminal');
    expectStatus(await finishCall(fixture, concurrentDncCalls[1]!, 'OPTED_OUT'), 200, 'concurrent callback DNC replay');
    const concurrentDncRows = await db.receptionistOptOut.findMany({
      where: { tenantId: fixture.tenantId, contactPhone: concurrentDncPhone, revokedAt: null },
    });
    expect(concurrentDncRows).toHaveLength(1);
    expect(concurrentDncRows[0]).toMatchObject({ channel: 'ALL' });
    for (const source of ['manual_api', 'patient_portal', 'retell_live_tool', 'retell_webhook']) {
      expect(await db.auditEvent.count({ where: {
        tenantId: fixture.tenantId,
        resourceId: concurrentDncRows[0]!.id,
        metadata: { path: ['source'], equals: source },
      } })).toBe(1);
      expect(await db.businessEvent.count({ where: {
        tenantId: fixture.tenantId,
        entityId: concurrentDncRows[0]!.id,
        payload: { path: ['source'], equals: source },
      } })).toBe(1);
    }
    safetyControls.add('CONCURRENT_GLOBAL_DNC_CONVERGENCE');

    await db.receptionistOptOut.create({ data: { tenantId: fixture.tenantId, clinicId: fixture.clinic.id, contactPhone: fixture.gatePatient.phone, channel: 'ALL', reason: 'synthetic gate' } });
    const dncIntentCount = await db.receptionistOutboundProviderIntent.count({ where: { tenantId: fixture.tenantId } });
    const dncBlocked = await launch(fixture, outboundCampaignId, gateTarget);
    expectStatus(dncBlocked, 200, 'DNC gate');
    expect(json(dncBlocked)).toMatchObject({ status: 'skipped', reason: 'opted_out' });
    expect(await db.receptionistOutboundProviderIntent.count({ where: { tenantId: fixture.tenantId } })).toBe(dncIntentCount);
    safetyControls.add('DNC_SUPPRESSION_GATE');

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
    safetyControls.add('QUIET_HOURS_GATE');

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
    safetyControls.add('CONCURRENCY_GATE');

    const voiceUsageLimit = await db.tenantUsageLimit.upsert({
      where: { tenantId_key: { tenantId: fixture.tenantId, key: 'voice_minutes' } },
      create: { tenantId: fixture.tenantId, key: 'voice_minutes', used: 0, limitValue: 0 },
      update: { used: 0, limitValue: 0 },
    });
    const tenantAiUsage = await db.tenantAiUsage.upsert({ where: { tenantId: fixture.tenantId }, create: { tenantId: fixture.tenantId, overageAllowed: false }, update: { overageAllowed: false } });
    expect(voiceUsageLimit).toMatchObject({ tenantId: fixture.tenantId, key: 'voice_minutes', limitValue: 0 });
    expect(tenantAiUsage).toMatchObject({ tenantId: fixture.tenantId, overageAllowed: false });
    const spendBlocked = await launch(fixture, outboundCampaignId, capacityTarget);
    expectStatus(spendBlocked, 402, 'spend gate');
    expect(json(spendBlocked)).toMatchObject({ status: 'blocked', reason: 'voice_minutes_limit_reached' });
    await db.tenantUsageLimit.update({ where: { tenantId_key: { tenantId: fixture.tenantId, key: 'voice_minutes' } }, data: { limitValue: 500 } });
    safetyControls.add('VOICE_SPEND_GATE');

    const stop = await app.inject({
      method: 'POST', url: '/v1/receptionist/outbound-control', headers: auth(fixture.tenantId, fixture.admin.id),
      payload: { stopped: true, reason: 'Synthetic backend control rehearsal emergency stop validation' },
    });
    expectStatus(stop, 200, 'emergency stop');
    expect(json(stop)).toMatchObject({ stopped: true });
    const stoppedLaunch = await launch(fixture, outboundCampaignId, capacityTarget);
    expectStatus(stoppedLaunch, 423, 'kill-switch launch gate');
    expect(json(stoppedLaunch)).toMatchObject({ status: 'blocked', reason: 'outbound_stopped' });
    await db.tenantAiUsage.update({ where: { tenantId: fixture.tenantId }, data: { killSwitch: false, killSwitchReason: null } });
    safetyControls.add('OPERATOR_KILL_SWITCH');

    await recordVoiceConsent(fixture, fixture.uncertaintyPatient.id);
    const unresolvedBeforeUncertainty = await db.receptionistCallLog.findMany({
      where: {
        tenantId: fixture.tenantId,
        OR: [
          { providerReconciliationStatus: 'REQUIRED' },
          {
            outcome: 'IN_PROGRESS', endedAt: null, retellCallId: null,
            outboundProviderIntent: { is: { boundaryVersion: 1, preSubmissionCancellable: false } },
          },
        ],
      },
      select: {
        id: true, direction: true, outcome: true, endedAt: true, retellCallId: true,
        providerReconciliationStatus: true, targetId: true,
      },
    });
    expect(unresolvedBeforeUncertainty).toEqual([]);
    env.RETELL_API_KEY = 'synthetic-nonmock-provider-signature';
    const providerFetch = vi.fn<typeof fetch>(async () => new Response(JSON.stringify({ error: 'synthetic unavailable' }), {
      status: 503, headers: { 'content-type': 'application/json' },
    }));
    setReceptionistBackendControlProviderFetchHandler(providerFetch);
    const uncertain = await launch(fixture, outboundCampaignId, uncertaintyTarget);
    expectStatus(uncertain, 202, 'provider uncertainty');
    expect(json(uncertain)).toMatchObject({
      status: 'reconciliation_required', error: 'retell_error_503', reviewRecorded: true, signalRecorded: true,
    });
    expect(providerFetch).toHaveBeenCalledTimes(1);
    const uncertainLog = await db.receptionistCallLog.findUniqueOrThrow({ where: { id: String(json(uncertain).callLogId) } });
    expect(uncertainLog).toMatchObject({
      outcome: 'ESCALATED', providerReconciliationStatus: 'REQUIRED', retellCallId: null,
      targetId: uncertaintyTarget.id,
    });
    const uncertainReviewTask = await db.staffTask.findUniqueOrThrow({ where: { id: String(json(uncertain).reviewTaskId) } });
    expect(uncertainReviewTask).toMatchObject({
      tenantId: fixture.tenantId,
      metadata: expect.objectContaining({ workflow: 'receptionist_outbound_reconciliation', callLogId: uncertainLog.id }),
    });
    const uncertainSignal = await db.operationalSignal.findUniqueOrThrow({ where: { id: String(json(uncertain).signalId) } });
    expect(uncertainSignal).toMatchObject({
      tenantId: fixture.tenantId, entityType: 'receptionistCallLog', entityId: uncertainLog.id,
    });
    const uncertainIntent = await db.receptionistOutboundProviderIntent.findFirstOrThrow({
      where: { tenantId: fixture.tenantId, callLogId: uncertainLog.id, targetId: uncertaintyTarget.id },
    });
    const uncertainSubmission = await db.receptionistOutboundProviderSubmission.findUniqueOrThrow({ where: { intentId: uncertainIntent.id } });
    expect(uncertainSubmission).toMatchObject({ tenantId: fixture.tenantId, callLogId: uncertainLog.id });
    env.RETELL_API_KEY = PROVIDER_SIGNATURE_SECRET;
    setReceptionistBackendControlProviderFetchHandler(null);
    safetyControls.add('PROVIDER_ACCEPTANCE_UNCERTAINTY');

    const evidenceRows = {
      callLogs: (await db.receptionistCallLog.findMany({ where: { tenantId: fixture.tenantId }, select: { id: true } })).map(row => row.id),
      canonicalAppointments: (await db.appointment.findMany({ where: { tenantId: fixture.tenantId, receptionistCallLogId: { not: null } }, select: { id: true } })).map(row => row.id),
      bookingRequests: (await db.appointmentRequest.findMany({ where: { tenantId: fixture.tenantId }, select: { id: true } })).map(row => row.id),
      recordingConsentEvents: (await db.receptionistRecordingConsentEvent.findMany({ where: { tenantId: fixture.tenantId }, select: { id: true } })).map(row => row.id),
      voiceConsentEvents: (await db.receptionistVoiceConsentEvent.findMany({ where: { tenantId: fixture.tenantId }, select: { id: true } })).map(row => row.id),
      providerIntents: (await db.receptionistOutboundProviderIntent.findMany({ where: { tenantId: fixture.tenantId }, select: { id: true } })).map(row => row.id),
      providerSubmissions: (await db.receptionistOutboundProviderSubmission.findMany({ where: { tenantId: fixture.tenantId }, select: { intentId: true } })).map(row => row.intentId),
      callbackClaims: (await db.idempotencyKey.findMany({ where: { tenantId: fixture.tenantId, scope: { startsWith: 'retell.' } }, select: { id: true } })).map(row => row.id),
      auditEvents: (await db.auditEvent.findMany({ where: { tenantId: fixture.tenantId }, select: { id: true } })).map(row => row.id),
      businessEvents: (await db.businessEvent.findMany({ where: { tenantId: fixture.tenantId }, select: { id: true } })).map(row => row.id),
      staffTasks: (await db.staffTask.findMany({ where: { tenantId: fixture.tenantId }, select: { id: true } })).map(row => row.id),
      operationalSignals: (await db.operationalSignal.findMany({ where: { tenantId: fixture.tenantId }, select: { id: true } })).map(row => row.id),
      usageRecords: [
        ...(await db.tenantUsageLimit.findMany({ where: { tenantId: fixture.tenantId }, select: { id: true } })).map(row => row.id),
        ...(await db.tenantAiUsage.findMany({ where: { tenantId: fixture.tenantId }, select: { id: true } })).map(row => row.id),
      ],
      suppressionRecords: (await db.receptionistOptOut.findMany({ where: { tenantId: fixture.tenantId, revokedAt: null }, select: { id: true } })).map(row => row.id),
    };
    const evidenceCounts = Object.fromEntries(Object.entries(evidenceRows).map(([key, ids]) => [key, ids.length])) as {
      [K in keyof typeof evidenceRows]: number;
    };
    expect(evidenceCounts.canonicalAppointments).toBeGreaterThanOrEqual(3);
    expect(evidenceCounts.providerIntents).toBeGreaterThanOrEqual(3);
    expect(evidenceCounts.providerSubmissions).toBe(evidenceCounts.providerIntents);
    expect(evidenceCounts.auditEvents).toBeGreaterThan(10);
    expect(evidenceCounts.businessEvents).toBeGreaterThan(10);
    expect(evidenceCounts.callbackClaims).toBeGreaterThanOrEqual(2);
    expect([...safetyControls].sort()).toEqual([...BACKEND_REHEARSAL_CONTROLS].sort());

    const runNonce = process.env.RECEPTIONIST_BACKEND_REHEARSAL_RUN_NONCE ?? 'direct-vitest-backend-rehearsal';
    const evidenceCategories = Object.fromEntries(Object.entries(evidenceRows).map(([category, identifiers]) => [
      category,
      evidenceCategoryTokens(runNonce, category, identifiers),
    ])) as { [K in keyof typeof evidenceRows]: string[] };
    const bindCategory = (category: keyof typeof evidenceRows) => evidenceCategoryBinding(evidenceCategories[category]);
    const evidenceBindings = {
      callLogsSha256: bindCategory('callLogs'),
      canonicalAppointmentsSha256: bindCategory('canonicalAppointments'),
      bookingRequestsSha256: bindCategory('bookingRequests'),
      recordingConsentEventsSha256: bindCategory('recordingConsentEvents'),
      voiceConsentEventsSha256: bindCategory('voiceConsentEvents'),
      providerIntentsSha256: bindCategory('providerIntents'),
      providerSubmissionsSha256: bindCategory('providerSubmissions'),
      callbackClaimsSha256: bindCategory('callbackClaims'),
      auditEventsSha256: bindCategory('auditEvents'),
      businessEventsSha256: bindCategory('businessEvents'),
      staffTasksSha256: bindCategory('staffTasks'),
      operationalSignalsSha256: bindCategory('operationalSignals'),
      usageRecordsSha256: bindCategory('usageRecords'),
      suppressionRecordsSha256: bindCategory('suppressionRecords'),
    };

    const git = (args: string[]) => execFileSync('git', args, { cwd: resolve('.'), encoding: 'utf8' }).trim();
    const source = {
      gitCommit: git(['rev-parse', 'HEAD']),
      gitTree: git(['rev-parse', 'HEAD^{tree}']),
      scenarioInputSha256: sha256(canonicalJson(RECEPTIONIST_BACKEND_CONTROL_REHEARSAL_SCENARIO)),
      runNonceSha256: sha256(runNonce),
      evidenceBindingSaltSha256: evidenceBindingKeySha256(runNonce),
    };
    const receipt = buildReceptionistBackendRehearsalReceipt({
      schema: RECEPTIONIST_BACKEND_REHEARSAL_SCHEMA,
      scenarioVersion: RECEPTIONIST_BACKEND_REHEARSAL_VERSION,
      rehearsalKind: 'SYNTHETIC_BACKEND_RECEPTIONIST_CONTROL_REHEARSAL',
      mode: {
        provider: 'MOCKED_PROVIDER_SEAM', data: 'SYNTHETIC_ONLY',
        network: 'EXTERNAL_BLOCKED_LOOPBACK_DATABASE_ONLY', externalWrites: false,
      },
      source,
      verdict: 'BACKEND_CONTROL_REHEARSAL_PASSED',
      autonomousPilotReady: false,
      checksumMeaning: 'INTEGRITY_CHECKSUM_NOT_INDEPENDENT_ATTESTATION',
      externalBlockedCapabilities: [...EXTERNAL_BLOCKED_VOICE_CAPABILITIES],
      journeyResults: {
        inboundBackendControls: 'PASSED',
        outboundBackendControls: 'PASSED',
        providerVoiceRuntime: 'EXTERNAL_BLOCKED',
      },
      evidenceCounts,
      evidenceBindings,
      safetyControls: [...BACKEND_REHEARSAL_CONTROLS],
      coverage: [...BACKEND_REHEARSAL_COVERAGE],
      redaction: {
        status: 'PASSED',
        omittedClasses: [...REDACTED_EVIDENCE_CLASSES],
        adversarialNotePersistence: 'DATABASE_ONLY_NOT_RECEIPT',
      },
    });
    const receiptPath = resolve(process.env.RECEPTIONIST_BACKEND_REHEARSAL_RECEIPT_PATH
      ?? '.rehearsal/receptionist-backend-control-rehearsal-receipt.json');
    const manifestPath = resolve(process.env.RECEPTIONIST_BACKEND_REHEARSAL_MANIFEST_PATH
      ?? '.rehearsal/receptionist-backend-control-rehearsal-evidence.json');
    const token = (domain: string, identifier: string) => evidenceToken(runNonce, domain, identifier);
    const manifest = buildReceptionistBackendRehearsalEvidenceManifest({
      schema: RECEPTIONIST_REHEARSAL_EVIDENCE_SCHEMA,
      source: {
        gitCommit: source.gitCommit,
        gitTree: source.gitTree,
        scenarioInputSha256: source.scenarioInputSha256,
        runNonceSha256: source.runNonceSha256,
        evidenceBindingKeySha256: source.evidenceBindingSaltSha256,
      },
      categories: evidenceCategories,
      relations: {
        handoff: {
          callLog: token('relation.handoff.callLog', emergencyLog.id),
          emergencyTask: token('relation.handoff.emergencyTask', emergencyTaskId),
          emergencySignal: token('relation.handoff.emergencySignal', emergencySignal.id),
          handoffTask: token('relation.handoff.handoffTask', handoffTaskId),
        },
        collision: {
          bookedCallLog: token('relation.collision.bookedCallLog', collisionBookedLog.id),
          appointment: token('relation.collision.appointment', collisionAppointmentId),
          reviewCallLog: token('relation.collision.reviewCallLog', collisionReviewLog.id),
          reviewRequest: token('relation.collision.reviewRequest', collisionReviewRequestId),
        },
        outbound: {
          target: token('relation.outbound.target', outboundTarget.id),
          callLog: token('relation.outbound.callLog', outboundLog.id),
          providerIntent: token('relation.outbound.providerIntent', providerIntent.id),
          providerSubmission: token('relation.outbound.providerSubmission', outboundProviderSubmission.intentId),
          providerCallback: token('relation.outbound.providerCallback', outboundCallId),
          appointment: token('relation.outbound.appointment', outboundAppointment.id),
          bookingRequest: token('relation.outbound.bookingRequest', outboundBookingRequest.id),
        },
        uncertainty: {
          target: token('relation.uncertainty.target', uncertaintyTarget.id),
          callLog: token('relation.uncertainty.callLog', uncertainLog.id),
          providerIntent: token('relation.uncertainty.providerIntent', uncertainIntent.id),
          providerSubmission: token('relation.uncertainty.providerSubmission', uncertainSubmission.intentId),
          reviewTask: token('relation.uncertainty.reviewTask', uncertainReviewTask.id),
          operationalSignal: token('relation.uncertainty.operationalSignal', uncertainSignal.id),
        },
        usage: {
          voiceLimit: token('relation.usage.voiceLimit', voiceUsageLimit.id),
          tenantAiUsage: token('relation.usage.tenantAiUsage', tenantAiUsage.id),
        },
      },
    });
    await writeReceptionistBackendRehearsalEvidenceManifest(manifestPath, manifest);
    await writeReceptionistBackendRehearsalReceipt(receiptPath, receipt);
    const renderedReceipt = JSON.stringify({ receipt, manifest });
    for (const prohibited of ['+12125550199', 'person@example.invalid', '1980-01-01', 'https://example.invalid', 'secret_token_probe']) {
      expect(renderedReceipt).not.toContain(prohibited);
    }
    for (const rawIdentifier of [
      emergencyLog.id, emergencyTaskId, emergencySignal.id, handoffTaskId,
      collisionBookedLog.id, collisionAppointmentId, collisionReviewLog.id, collisionReviewRequestId,
      outboundTarget.id, outboundLog.id, providerIntent.id, outboundCallId, outboundAppointment.id,
      outboundBookingRequest.id, uncertainLog.id, uncertainReviewTask.id, uncertainSignal.id,
    ]) expect(renderedReceipt).not.toContain(rawIdentifier);
    console.log(`[synthetic-backend-receptionist-control-rehearsal] ${JSON.stringify({
      verdict: receipt.verdict,
      autonomousPilotReady: receipt.autonomousPilotReady,
      providerVoiceRuntime: receipt.journeyResults.providerVoiceRuntime,
      safetyControls: receipt.safetyControls.length,
      payloadSha256: receipt.integrity.canonicalPayloadSha256,
    })}`);
  }, 180_000);
});
