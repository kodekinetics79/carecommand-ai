import 'dotenv/config';
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';

// Proves the technical right-of-access / data-subject export is backend-enforced,
// snapshot-consistent, complete beyond the legacy cap, security-redacted, and
// truthful about repository/external delivery limits.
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
const { buildPatientDataExport } = await import('../lib/patientDataExport');
const { runWithTenantContext } = await import('../lib/tenantContext');
const { seedComplianceBaseline } = await import('../modules/compliance/baseline');

let app: FastifyInstance;
const createdTenantIds: string[] = [];

type Role = 'ADMIN' | 'PROVIDER' | 'FRONT_DESK' | 'COMPLIANCE_OFFICER';

async function makeTenant() {
  const id = randomUUID();
  await db.tenant.create({ data: { id, name: `dsr-${id.slice(0, 6)}`, slug: `dsr-${id.slice(0, 8)}` } });
  createdTenantIds.push(id);
  const branch = await db.branch.create({ data: { tenantId: id, name: 'b', location: 'x' } });
  const patient = await db.patient.create({ data: { tenantId: id, branchId: branch.id, firstName: 'Jane', lastName: 'Roe', lifecycleStage: 'ACTIVE' } });
  await db.consentEvent.create({ data: { tenantId: id, patientId: patient.id, purpose: 'SMS', granted: true, source: 'intake' } });
  const users: Record<Role, string> = {} as Record<Role, string>;
  for (const role of ['ADMIN', 'PROVIDER', 'FRONT_DESK', 'COMPLIANCE_OFFICER'] as Role[]) {
    const u = await db.user.create({ data: { tenantId: id, role, active: true, email: `${role}-${id.slice(0, 8)}@dsr.test`, displayName: role } });
    users[role] = u.id;
  }
  return { id, branchId: branch.id, patientId: patient.id, users };
}

const tok = (tenantId: string, userId: string) => app.jwt.sign({ userId, tenantId, role: 'OWNER', type: 'access' });
const auth = (t: string) => ({ authorization: `Bearer ${t}` });
const exportUrl = (patientId: string) => `/v1/patients/${patientId}/data-export`;

beforeAll(async () => { app = await buildApp(); }, 60_000);

afterAll(async () => {
  for (const id of createdTenantIds) await db.tenant.delete({ where: { id } }).catch(() => {});
  await app?.close();
  await db.$disconnect();
});

describe('technical patient data-access export — least-privilege, tenant-isolated, audited', () => {
  it('rejects unauthenticated access (401)', async () => {
    const t = await makeTenant();
    const res = await app.inject({ method: 'GET', url: exportUrl(t.patientId) });
    expect(res.statusCode).toBe(401);
  });

  it('denies roles without patient:export (PROVIDER, FRONT_DESK → 403)', async () => {
    const t = await makeTenant();
    for (const role of ['PROVIDER', 'FRONT_DESK'] as Role[]) {
      const res = await app.inject({ method: 'GET', url: exportUrl(t.patientId), headers: auth(tok(t.id, t.users[role])) });
      expect(res.statusCode).toBe(403);
      expect(res.json().permission).toBe('patient:export');
    }
  });

  it('allows ADMIN and COMPLIANCE_OFFICER, returns a versioned manifest, and audits the truthful inline lifecycle', async () => {
    const t = await makeTenant();
    for (const role of ['ADMIN', 'COMPLIANCE_OFFICER'] as Role[]) {
      const res = await app.inject({ method: 'GET', url: exportUrl(t.patientId), headers: auth(tok(t.id, t.users[role])) });
      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(body.exportType).toBe('patient_data_access');
      expect(body.schemaVersion).toBe('2026-08-01.5');
      expect(body.patient.id).toBe(t.patientId);
      expect(body.records.consentEvents.length).toBe(1); // the seeded consent
      expect(body.counts.consentEvents).toBe(1);
      expect(body.manifest.find((item: { key: string }) => item.key === 'consentEvents')).toMatchObject({ total: 1, exported: 1, truncated: false, unavailable: false });
      expect(body.manifest.find((item: { key: string }) => item.key === 'portalAccessRequests')).toMatchObject({ total: null, exported: 0, unavailable: true });
      expect(body.manifest.find((item: { key: string }) => item.key === 'receptionistCallLogs')).toMatchObject({ total: null, exported: 0, unavailable: true });
      expect(body.delivery).toMatchObject({ method: 'authenticated_inline_response', storageArtifactCreated: false, recipientDeliveryConfirmed: false });
      expect(body.integrity.sha256).toMatch(/^[0-9a-f]{64}$/);
      expect(res.headers['cache-control']).toContain('no-store');
      expect(res.headers['content-disposition']).toBe('attachment; filename="patient-data-export.json"');
    }
    for (const action of ['patient.data_export.requested', 'patient.data_export.generated', 'patient.data_export.response_prepared']) {
      expect(await db.auditEvent.count({ where: { tenantId: t.id, action, resourceId: t.patientId } })).toBe(2);
    }
  });

  it('does not allow exporting another tenant\'s patient (404, no existence leak)', async () => {
    const [a, b] = [await makeTenant(), await makeTenant()];
    const res = await app.inject({ method: 'GET', url: exportUrl(b.patientId), headers: auth(tok(a.id, a.users.ADMIN)) });
    expect(res.statusCode).toBe(404);
  });

  it('honors database-backed permission overrides and assigned-branch scope', async () => {
    const t = await makeTenant();
    const otherBranch = await db.branch.create({ data: { tenantId: t.id, name: 'other', location: 'y' } });
    const otherPatient = await db.patient.create({ data: { tenantId: t.id, branchId: otherBranch.id, firstName: 'Other', lastName: 'Branch' } });
    const crossBranchPayment = await db.paymentRequest.create({ data: {
      tenantId: t.id, branchId: otherBranch.id, patientId: t.patientId,
      amount: 99, status: 'pending', reason: 'cross-branch fixture', mode: 'sandbox',
    } });
    await db.user.update({ where: { id: t.users.COMPLIANCE_OFFICER }, data: { branchId: t.branchId } });
    const branchToken = auth(tok(t.id, t.users.COMPLIANCE_OFFICER));
    const branchResult = await app.inject({ method: 'GET', url: exportUrl(t.patientId), headers: branchToken });
    expect(branchResult.statusCode).toBe(200);
    expect(branchResult.json().scope).toMatchObject({ mode: 'assigned_branch', branchId: t.branchId });
    expect(branchResult.json().records.paymentRequests.map((row: { id: string }) => row.id)).not.toContain(crossBranchPayment.id);
    expect((await app.inject({ method: 'GET', url: exportUrl(otherPatient.id), headers: branchToken })).statusCode).toBe(404);

    const tenantResult = await app.inject({ method: 'GET', url: exportUrl(t.patientId), headers: auth(tok(t.id, t.users.ADMIN)) });
    expect(tenantResult.statusCode).toBe(200);
    expect(tenantResult.json().scope).toMatchObject({ mode: 'tenant', branchId: null });
    expect(tenantResult.json().records.paymentRequests.map((row: { id: string }) => row.id)).toContain(crossBranchPayment.id);

    await db.roleDefinition.create({ data: {
      tenantId: t.id, name: 'Admin override', roleKey: 'ADMIN', description: 'no export', permissions: [],
    } });
    const denied = await app.inject({ method: 'GET', url: exportUrl(t.patientId), headers: auth(tok(t.id, t.users.ADMIN)) });
    expect(denied.statusCode).toBe(403);
  });

  it('fails closed when independent links disagree about patient ownership', async () => {
    const t = await makeTenant();
    const otherPatient = await db.patient.create({ data: { tenantId: t.id, branchId: t.branchId, firstName: 'Other', lastName: 'Subject' } });
    const startsAt = new Date(Date.now() + 86_400_000);
    const appointment = await db.appointment.create({ data: {
      tenantId: t.id, branchId: t.branchId, patientId: t.patientId,
      service: 'Follow-up', startsAt, endsAt: new Date(startsAt.getTime() + 1_800_000),
      status: 'CONFIRMED', channel: 'CALL',
    } });
    await db.paymentRequest.create({ data: {
      tenantId: t.id, branchId: t.branchId, patientId: otherPatient.id, appointmentId: appointment.id,
      amount: 25, status: 'pending', reason: 'contradictory fixture', mode: 'sandbox',
    } });

    const res = await app.inject({ method: 'GET', url: exportUrl(t.patientId), headers: auth(tok(t.id, t.users.ADMIN)) });
    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({
      kind: 'blocked',
      code: 'patient_export_attribution_conflict',
      domain: 'paymentRequests',
      storageAvailable: false,
      deliveryAvailable: false,
    });
    expect(await db.auditEvent.count({ where: { tenantId: t.id, action: 'patient.data_export.generation_blocked', resourceId: t.patientId } })).toBe(1);
  });

  it('fails closed on same-tenant, same-branch reading and notification ownership conflicts', async () => {
    const readingTenant = await makeTenant();
    const readingOther = await db.patient.create({ data: { tenantId: readingTenant.id, branchId: readingTenant.branchId, firstName: 'Reading', lastName: 'Other' } });
    const reading = await db.deviceReading.create({ data: {
      tenantId: readingTenant.id, branchId: readingTenant.branchId, patientId: readingTenant.patientId,
      readingType: 'blood_pressure', value: '120/80', capturedAt: new Date(),
    } });
    await db.readingAlert.create({ data: {
      tenantId: readingTenant.id, branchId: readingTenant.branchId, patientId: readingOther.id,
      readingId: reading.id, severity: 'high', alertType: 'abnormal_reading', generatedReason: 'synthetic contradiction',
    } });
    const readingResult = await app.inject({ method: 'GET', url: exportUrl(readingTenant.patientId), headers: auth(tok(readingTenant.id, readingTenant.users.ADMIN)) });
    expect(readingResult.statusCode).toBe(409);
    expect(readingResult.json()).toMatchObject({ code: 'patient_export_attribution_conflict', domain: 'readingAlerts' });

    const notificationTenant = await makeTenant();
    const notificationOther = await db.patient.create({ data: { tenantId: notificationTenant.id, branchId: notificationTenant.branchId, firstName: 'Notice', lastName: 'Other' } });
    const otherReading = await db.deviceReading.create({ data: {
      tenantId: notificationTenant.id, branchId: notificationTenant.branchId, patientId: notificationOther.id,
      readingType: 'glucose', value: '250', capturedAt: new Date(),
    } });
    const otherAlert = await db.readingAlert.create({ data: {
      tenantId: notificationTenant.id, branchId: notificationTenant.branchId, patientId: notificationOther.id,
      readingId: otherReading.id, severity: 'high', alertType: 'abnormal_reading', generatedReason: 'other patient',
    } });
    await db.notificationEvent.create({ data: {
      tenantId: notificationTenant.id, patientId: notificationTenant.patientId, alertId: otherAlert.id,
      recipientType: 'patient', channel: 'sms', source: 'synthetic-conflict', consentChecked: true, consentResult: 'granted',
    } });
    const notificationResult = await app.inject({ method: 'GET', url: exportUrl(notificationTenant.patientId), headers: auth(tok(notificationTenant.id, notificationTenant.users.ADMIN)) });
    expect(notificationResult.statusCode).toBe(409);
    expect(notificationResult.json()).toMatchObject({ code: 'patient_export_attribution_conflict', domain: 'notificationEvents' });
  });

  it('rejects same-tenant direct-patient/lead ambiguity at the database boundary', async () => {
    const t = await makeTenant();
    const otherPatient = await db.patient.create({ data: { tenantId: t.id, branchId: t.branchId, firstName: 'Lead', lastName: 'Other' } });
    const lead = await db.lead.create({ data: {
      tenantId: t.id, patientId: t.patientId, name: 'Target lead', channel: 'CALL', service: 'Follow-up', stage: 'qualified', source: 'patient',
    } });
    await expect(db.communicationConsent.create({ data: {
      tenantId: t.id, patientId: otherPatient.id, leadId: lead.id, channel: 'sms', status: 'granted', source: 'synthetic-conflict',
    } })).rejects.toThrow(/CommunicationConsent_exact_identity_check/);
    const res = await app.inject({ method: 'GET', url: exportUrl(t.patientId), headers: auth(tok(t.id, t.users.ADMIN)) });
    expect(res.statusCode).toBe(200);
    expect(res.json().records.communicationConsents).toHaveLength(0);
  });

  it.each(['directPatient', 'lead', 'bookedAppointment'] as const)(
    'rejects or blocks a call-derived appointment request attributed by %s when the call has another patient appointment',
    async attribution => {
      const t = await makeTenant();
      const otherPatient = await db.patient.create({ data: { tenantId: t.id, branchId: t.branchId, firstName: 'Call', lastName: 'Other' } });
      const providerUser = await db.user.create({ data: {
        tenantId: t.id, role: 'PROVIDER', active: true, email: `dsr-provider-${randomUUID()}@example.test`, displayName: 'Synthetic Provider',
      } });
      const provider = await db.providerProfile.create({ data: {
        tenantId: t.id, branchId: t.branchId, userId: providerUser.id, specialty: 'Primary Care',
      } });
      const call = await db.receptionistCallLog.create({ data: {
        tenantId: t.id, retellCallId: `dsr-conflict-${randomUUID()}`, direction: 'inbound', outcome: 'IN_PROGRESS',
        transcriptSummary: 'other-patient-secret-transcript',
      } });
      const startsAt = new Date(Date.now() + 259_200_000);
      await db.appointment.create({ data: {
        tenantId: t.id, branchId: t.branchId, patientId: otherPatient.id, receptionistCallLogId: call.id,
        providerProfileId: provider.id, providerRef: provider.id,
        service: 'Other patient visit', startsAt, endsAt: new Date(startsAt.getTime() + 1_800_000), status: 'CONFIRMED', channel: 'CALL',
      } });
      const lead = await db.lead.create({ data: {
        tenantId: t.id, patientId: t.patientId, name: 'Target lead', channel: 'CALL', service: 'Follow-up', stage: 'qualified', source: 'patient',
      } });
      const targetAppointment = await db.appointment.create({ data: {
        tenantId: t.id, branchId: t.branchId, patientId: t.patientId,
        service: 'Target visit', startsAt: new Date(startsAt.getTime() + 3_600_000), endsAt: new Date(startsAt.getTime() + 5_400_000), status: 'CONFIRMED', channel: 'CALL',
      } });
      const createRequest = db.appointmentRequest.create({ data: {
        tenantId: t.id,
        branchId: t.branchId,
        callLogId: call.id,
        ...(attribution === 'directPatient' ? { patientId: t.patientId } : {}),
        ...(attribution === 'lead' ? { leadId: lead.id } : {}),
        ...(attribution === 'bookedAppointment' ? { bookedAppointmentId: targetAppointment.id } : {}),
        requestedService: 'Target request', status: 'PENDING_REVIEW', source: 'ai_receptionist',
        rawCollectedFields: { privateNote: 'must-never-leak-call-request-secret' },
      } });

      if (attribution === 'bookedAppointment') {
        // The composite DB constraint requires the booked appointment and
        // request to name the same source call, while a call can source only
        // one appointment. The cross-patient permutation is rejected at write.
        await expect(createRequest).rejects.toThrow(/Foreign key constraint violated/);
        expect(await db.appointmentRequest.count({ where: { tenantId: t.id, callLogId: call.id } })).toBe(0);
        return;
      }
      await createRequest;

      const res = await app.inject({ method: 'GET', url: exportUrl(t.patientId), headers: auth(tok(t.id, t.users.ADMIN)) });
      expect(res.statusCode).toBe(409);
      expect(res.json()).toMatchObject({ code: 'patient_export_attribution_conflict', domain: 'appointmentRequests' });
      expect(res.body).not.toContain('must-never-leak-call-request-secret');
      expect(res.body).not.toContain('other-patient-secret-transcript');
    },
  );

  it('exports archived retained records and all rows beyond the legacy 1000-row cap in deterministic order', async () => {
    const t = await makeTenant();
    await db.consentEvent.createMany({ data: Array.from({ length: 1005 }, (_, index) => ({
      tenantId: t.id,
      patientId: t.patientId,
      purpose: index % 2 ? 'EMAIL' : 'SMS',
      granted: index % 3 !== 0,
      source: `bulk-${String(index).padStart(4, '0')}`,
    })) });
    await db.patient.update({ where: { id: t.patientId }, data: { deletedAt: new Date(), lifecycleStage: 'INACTIVE' } });

    const res = await app.inject({ method: 'GET', url: exportUrl(t.patientId), headers: auth(tok(t.id, t.users.ADMIN)) });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.patient.deletedAt).not.toBeNull();
    expect(body.records.consentEvents).toHaveLength(1006);
    expect(body.counts.consentEvents).toBe(1006);
    expect(body.manifest.find((item: { key: string }) => item.key === 'consentEvents')).toMatchObject({ total: 1006, exported: 1006, truncated: false });
    expect(body.completeness.boundedWorkRecords).toBeGreaterThan(body.completeness.totalExportedRecords); // patient row is charged
    const ids = body.records.consentEvents.map((row: { id: string }) => row.id);
    expect(ids).toEqual([...ids].sort());
  });

  it('includes formerly omitted patient domains and redacts bearer/security/provider envelope fields', async () => {
    const t = await makeTenant();
    const secretToken = randomUUID();
    const ipAddressHash = `ip-${randomUUID()}`;
    const userAgentHash = `ua-${randomUUID()}`;
    await db.patientConsentRecord.create({ data: {
      tenantId: t.id, patientId: t.patientId, consentType: 'privacy', status: 'accepted',
      ipAddressHash, userAgentHash,
    } });
    await db.review.create({ data: { tenantId: t.id, patientId: t.patientId, branchId: t.branchId, rating: 4, text: 'Patient review', platform: 'internal', sentiment: 'positive' } });
    await db.deviceReading.create({ data: { tenantId: t.id, patientId: t.patientId, branchId: t.branchId, readingType: 'glucose', value: '105', numericValue: 105, capturedAt: new Date(), rawPayload: { accessToken: 'provider-secret', patientValue: '105' } } });
    const payment = await db.paymentRequest.create({ data: {
      tenantId: t.id, branchId: t.branchId, patientId: t.patientId, amount: 25,
      status: 'pending', reason: 'copay', mode: 'sandbox', publicToken: secretToken,
      paymentUrl: `https://pay.invalid/${secretToken}`, providerReference: 'provider-ref-private',
    } });
    await db.paymentTransaction.create({ data: {
      tenantId: t.id, branchId: t.branchId, patientId: t.patientId, paymentRequestId: payment.id,
      amount: 25, status: 'pending', mode: 'sandbox', providerReference: 'transaction-ref-private',
      rawResponse: { clientSecret: 'processor-secret', status: 'pending' },
    } });
    const reviewRequest = await db.reviewRequest.create({ data: {
      tenantId: t.id, branchId: t.branchId, patientId: t.patientId, channel: 'SMS',
      requestType: 'post_visit', status: 'DLQ', message: 'Please tell us about your visit.',
    } });
    const deliveryIntent = await db.reviewRequestDeliveryIntent.create({ data: {
      tenantId: t.id, branchId: t.branchId, reviewRequestId: reviewRequest.id, patientId: t.patientId,
      channel: 'sms', provider: 'twilio', idempotencyKey: 'a'.repeat(64),
      destinationHash: 'b'.repeat(64), contentHash: 'c'.repeat(64), state: 'DLQ', attemptCount: 1,
      lastFailureCode: 'AMBIGUOUS_PROVIDER_OUTCOME', deadLetteredAt: new Date(), completedAt: new Date(),
    } });
    const disposition = await db.reviewRequestDeliveryDisposition.create({ data: {
      tenantId: t.id, branchId: t.branchId, intentId: deliveryIntent.id, actorUserId: t.users.ADMIN,
      version: 1, disposition: 'outcome_unknown', reasonCode: 'provider_console_verified',
      attestationVersion: 'review-delivery-disposition-v1', evidenceReference: 'provider:REFERENCE123',
    } });

    const res = await app.inject({ method: 'GET', url: exportUrl(t.patientId), headers: auth(tok(t.id, t.users.ADMIN)) });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.records.reviews).toHaveLength(1);
    expect(body.records.deviceReadings).toHaveLength(1);
    expect(body.records.paymentRequests[0].publicToken).toBe('[REDACTED_INTERNAL_SECURITY_METADATA]');
    expect(body.records.paymentRequests[0].paymentUrl).toBe('[REDACTED_INTERNAL_SECURITY_METADATA]');
    expect(body.records.paymentTransactions[0].rawResponse).toBe('[REDACTED_INTERNAL_SECURITY_METADATA]');
    expect(body.records.deviceReadings[0].rawPayload).toBe('[REDACTED_INTERNAL_SECURITY_METADATA]');
    expect(body.records.patientConsentRecords[0].ipAddressHash).toBe('[REDACTED_INTERNAL_SECURITY_METADATA]');
    expect(body.records.patientConsentRecords[0].userAgentHash).toBe('[REDACTED_INTERNAL_SECURITY_METADATA]');
    expect(body.records.reviewRequestDeliveryDispositions).toEqual([{
      id: disposition.id,
      intentId: deliveryIntent.id,
      version: 1,
      disposition: 'outcome_unknown',
      reasonCode: 'provider_console_verified',
      attestationVersion: 'review-delivery-disposition-v1',
      evidenceReference: 'provider:REFERENCE123',
      createdAt: expect.any(String),
    }]);
    expect(body.manifest.find((item: { key: string }) => item.key === 'reviewRequestDeliveryDispositions')).toMatchObject({
      total: 1, exported: 1, truncated: false, unavailable: false,
    });
    expect(body.records.reviewRequestDeliveryDispositions[0]).not.toHaveProperty('actorUserId');
    expect(body.records.reviewRequestDeliveryDispositions[0]).not.toHaveProperty('tenantId');
    expect(body.records.reviewRequestDeliveryDispositions[0]).not.toHaveProperty('branchId');
    const serialized = res.body;
    expect(serialized).not.toContain(secretToken);
    expect(serialized).not.toContain('provider-secret');
    expect(serialized).not.toContain('processor-secret');
    expect(serialized).not.toContain(ipAddressHash);
    expect(serialized).not.toContain(userAgentHash);
    expect(body.completeness.redactedSecurityValues).toBeGreaterThan(0);
  });

  it('follows typed appointment and lead ownership chains without contact or JSON guessing', async () => {
    const t = await makeTenant();
    const startsAt = new Date(Date.now() + 86_400_000);
    const appointment = await db.appointment.create({ data: {
      tenantId: t.id, branchId: t.branchId, patientId: t.patientId,
      service: 'Follow-up', startsAt, endsAt: new Date(startsAt.getTime() + 1_800_000),
      status: 'CONFIRMED', channel: 'CALL',
    } });
    const payment = await db.paymentRequest.create({ data: {
      tenantId: t.id, branchId: t.branchId, patientId: null, appointmentId: appointment.id,
      amount: 15, status: 'pending', reason: 'visit deposit', mode: 'sandbox',
    } });
    await db.paymentTransaction.create({ data: {
      tenantId: t.id, branchId: t.branchId, patientId: null, appointmentId: appointment.id,
      paymentRequestId: payment.id, amount: 15, status: 'pending', mode: 'sandbox',
    } });
    const lead = await db.lead.create({ data: {
      tenantId: t.id, patientId: t.patientId, name: 'Linked lead', channel: 'CALL',
      service: 'Follow-up', stage: 'qualified', source: 'patient',
    } });
    await db.campaignSuppression.create({ data: { tenantId: t.id, leadId: lead.id, channel: 'sms', reason: 'patient request', active: true } });
    await db.appointmentRequest.create({ data: { tenantId: t.id, branchId: t.branchId, leadId: lead.id, requestedService: 'Follow-up', status: 'PENDING_REVIEW', source: 'staff' } });
    await db.patientIntakePacket.create({ data: { tenantId: t.id, leadId: lead.id, status: 'draft', source: 'staff' } });

    const res = await app.inject({ method: 'GET', url: exportUrl(t.patientId), headers: auth(tok(t.id, t.users.ADMIN)) });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.records.paymentRequests.map((row: { id: string }) => row.id)).toContain(payment.id);
    expect(body.records.paymentTransactions).toHaveLength(1);
    expect(body.records.campaignSuppressions).toHaveLength(1);
    expect(body.records.appointmentRequests).toHaveLength(1);
    expect(body.records.intakePackets).toHaveLength(1);
    expect(body.completeness.boundedWorkRecords).toBeGreaterThan(body.completeness.totalExportedRecords + 1); // patient plus typed attribution anchors are charged
  });

  it('holds one repeatable-read snapshot when a patient record mutates concurrently', async () => {
    const t = await makeTenant();
    await db.review.create({ data: { tenantId: t.id, patientId: t.patientId, branchId: t.branchId, rating: 5, text: 'before', platform: 'internal', sentiment: 'positive' } });
    let mutated = false;
    const result = await runWithTenantContext(t.id, tx => buildPatientDataExport(tx, {
      tenantId: t.id,
      patientId: t.patientId,
      actorUserId: t.users.ADMIN,
    }, {
      afterDomain: async domain => {
        if (domain !== 'consentEvents' || mutated) return;
        mutated = true;
        await db.$transaction(async fixtureTx => {
          await fixtureTx.consentEvent.create({ data: { tenantId: t.id, patientId: t.patientId, purpose: 'EMAIL', granted: true, source: 'concurrent' } });
          await fixtureTx.review.create({ data: { tenantId: t.id, patientId: t.patientId, branchId: t.branchId, rating: 3, text: 'concurrent', platform: 'internal', sentiment: 'neutral' } });
        });
      },
    }), { id: t.users.ADMIN, role: 'ADMIN' }, { isolationLevel: 'RepeatableRead' });
    expect(result?.kind).toBe('complete');
    if (!result || result.kind !== 'complete') throw new Error('expected complete export');
    expect(result.records.consentEvents).toHaveLength(1);
    expect(result.records.reviews).toHaveLength(1);
    expect(await db.consentEvent.count({ where: { tenantId: t.id, patientId: t.patientId } })).toBe(2);
    expect(await db.review.count({ where: { tenantId: t.id, patientId: t.patientId } })).toBe(2);
  });

  it('does not overwrite a controller-approved retention policy during idempotent baseline seeding', async () => {
    const t = await makeTenant();
    await db.dataRetentionPolicy.create({ data: {
      tenantId: t.id,
      dataClass: 'patient',
      retentionDays: 4321,
      legalBasis: 'Approved jurisdictional record schedule LEGAL-42',
      status: 'active',
    } });
    await db.dataRetentionPolicy.create({ data: {
      tenantId: t.id,
      dataClass: 'appointment',
      retentionDays: 2555,
      legalBasis: 'Clinical record retention.',
      status: 'active',
    } });
    await db.$transaction(tx => seedComplianceBaseline({ transaction: tx, atomicBoundary: 'active_prisma_transaction' }, t.id));
    await db.$transaction(tx => seedComplianceBaseline({ transaction: tx, atomicBoundary: 'active_prisma_transaction' }, t.id)); // repair evidence is idempotent
    const policy = await db.dataRetentionPolicy.findUniqueOrThrow({ where: { tenantId_dataClass: { tenantId: t.id, dataClass: 'patient' } } });
    expect(policy.retentionDays).toBe(4321);
    expect(policy.legalBasis).toBe('Approved jurisdictional record schedule LEGAL-42');
    const repairedLegacyPolicy = await db.dataRetentionPolicy.findUniqueOrThrow({ where: { tenantId_dataClass: { tenantId: t.id, dataClass: 'appointment' } } });
    expect(repairedLegacyPolicy.retentionDays).toBe(2555);
    expect(repairedLegacyPolicy.legalBasis).toBe('Provisional clinical-record default; controller legal/HIM approval required before enforcement.');
    const repairAudits = await db.auditEvent.findMany({ where: {
      tenantId: t.id,
      action: 'compliance.retention.legacy_baseline_repaired',
      resource: 'dataRetentionPolicy',
      resourceId: 'appointment',
    } });
    expect(repairAudits).toHaveLength(1);
    expect(repairAudits[0]?.metadata).toMatchObject({
      source: 'exact_legacy_seed_fingerprint',
      changedRows: 1,
      dataClass: 'appointment',
      controllerPolicyOverwritten: false,
    });

    await expect(seedComplianceBaseline(db as never, t.id)).rejects.toThrow('requires an active Prisma transaction client');
    await expect(seedComplianceBaseline({
      transaction: db as never,
      atomicBoundary: 'active_prisma_transaction',
    }, t.id)).rejects.toThrow('requires an active Prisma transaction client');
  });

  it('rolls back legacy retention repair and its provenance together, then permits an atomic retry', async () => {
    const t = await makeTenant();
    await db.dataRetentionPolicy.create({ data: {
      tenantId: t.id,
      dataClass: 'appointment',
      retentionDays: 2555,
      legalBasis: 'Clinical record retention.',
      status: 'active',
    } });

    await expect(db.$transaction(async tx => {
      await seedComplianceBaseline({ transaction: tx, atomicBoundary: 'active_prisma_transaction' }, t.id);
      throw new Error('synthetic transaction failure after provenance write');
    })).rejects.toThrow('synthetic transaction failure');
    const afterRollback = await db.dataRetentionPolicy.findUniqueOrThrow({ where: { tenantId_dataClass: { tenantId: t.id, dataClass: 'appointment' } } });
    expect(afterRollback.legalBasis).toBe('Clinical record retention.');
    expect(await db.auditEvent.count({ where: { tenantId: t.id, action: 'compliance.retention.legacy_baseline_repaired' } })).toBe(0);

    await db.$transaction(tx => seedComplianceBaseline({ transaction: tx, atomicBoundary: 'active_prisma_transaction' }, t.id));
    const afterRetry = await db.dataRetentionPolicy.findUniqueOrThrow({ where: { tenantId_dataClass: { tenantId: t.id, dataClass: 'appointment' } } });
    expect(afterRetry.legalBasis).toBe('Provisional clinical-record default; controller legal/HIM approval required before enforcement.');
    expect(await db.auditEvent.count({ where: {
      tenantId: t.id,
      action: 'compliance.retention.legacy_baseline_repaired',
      resourceId: 'appointment',
    } })).toBe(1);
  });
});
