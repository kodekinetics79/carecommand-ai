import 'dotenv/config';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type { UserRole } from '../generated/prisma/enums';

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
const { INTAKE_ACKNOWLEDGEMENTS, hashIntakeToken, issueIntakeToken } = await import('../lib/intake');
const { issuePortalSession } = await import('../lib/portalAuth');
const { runWithTenantContext } = await import('../lib/tenantContext');

let app: FastifyInstance;
const tenantIds: string[] = [];
const databaseCleanup: Array<() => Promise<void>> = [];

async function makeTenant() {
  const id = randomUUID();
  tenantIds.push(id);
  await db.tenant.create({ data: { id, name: `intake-${id.slice(0, 8)}`, slug: `intake-${id.slice(0, 8)}` } });
  const plan = await db.subscriptionPlan.findUniqueOrThrow({ where: { key: 'enterprise' } });
  await db.tenantSubscription.create({ data: { tenantId: id, planId: plan.id, status: 'ACTIVE', startedAt: new Date() } });
  await recomputeEntitlements(id, db);
  const branchA = await db.branch.create({ data: { tenantId: id, name: 'Branch A', location: 'A', timezone: 'UTC' } });
  const branchB = await db.branch.create({ data: { tenantId: id, name: 'Branch B', location: 'B', timezone: 'UTC' } });
  const patientA = await db.patient.create({ data: { tenantId: id, branchId: branchA.id, firstName: 'Alex', lastName: 'A', lifecycleStage: 'ACTIVE' } });
  const patientB = await db.patient.create({ data: { tenantId: id, branchId: branchB.id, firstName: 'Blair', lastName: 'B', lifecycleStage: 'ACTIVE' } });
  const appointmentA = await db.appointment.create({ data: { tenantId: id, branchId: branchA.id, patientId: patientA.id, service: 'Visit A', startsAt: new Date(Date.now() + 86_400_000), endsAt: new Date(Date.now() + 88_200_000), channel: 'EMAIL' } });
  const appointmentB = await db.appointment.create({ data: { tenantId: id, branchId: branchB.id, patientId: patientB.id, service: 'Visit B', startsAt: new Date(Date.now() + 172_800_000), endsAt: new Date(Date.now() + 174_600_000), channel: 'EMAIL' } });
  const users = {} as Record<'providerA' | 'frontA' | 'managerA' | 'auditor', { id: string; role: UserRole; branchId: string | null }>;
  for (const [key, role, branchId] of [
    ['providerA', 'PROVIDER', branchA.id],
    ['frontA', 'FRONT_DESK', branchA.id],
    ['managerA', 'MANAGER', branchA.id],
    ['auditor', 'AUDITOR', null],
  ] as const) {
    const row = await db.user.create({ data: { tenantId: id, branchId, role, active: true, email: `${key}-${id.slice(0, 8)}@intake.test`, displayName: key } });
    users[key] = { id: row.id, role, branchId };
  }
  return { id, branchA, branchB, patientA, patientB, appointmentA, appointmentB, users };
}

function headers(t: { id: string }, user: { id: string; role: UserRole; branchId: string | null }) {
  return { authorization: `Bearer ${app.jwt.sign({ userId: user.id, tenantId: t.id, role: user.role, branchId: user.branchId, type: 'access' })}`, 'x-forwarded-for': '203.0.113.41' };
}

async function makePacket(tenantId: string, patientId: string, appointmentId: string, sectionTypes = ['demographics']) {
  return db.patientIntakePacket.create({
    data: {
      tenantId, patientId, appointmentId, status: 'sent', source: 'staff',
      sections: { create: sectionTypes.map(sectionType => ({ tenantId, sectionType, status: 'pending' })) },
    },
  });
}

beforeAll(async () => { app = await buildApp(); }, 60_000);
afterAll(async () => {
  for (const cleanup of databaseCleanup.reverse()) await cleanup().catch(() => {});
  for (const id of tenantIds) await db.tenant.delete({ where: { id } }).catch(() => {});
  await app?.close();
  await db.$disconnect();
});

describe('public intake logger-boundary credential privacy', () => {
  it('redacts the raw token for GET/save/submit success, validation, conflict, and server-error logs', async () => {
    const lines: string[] = [];
    const loggingApp = await buildApp({ loggerStream: { write: message => { lines.push(message); } } });
    const t = await makeTenant();
    const packet = await makePacket(t.id, t.patientA.id, t.appointmentA.id, ['demographics']);
    const token = await runWithTenantContext(t.id, () => issueIntakeToken(t.id, packet.id), { id: t.users.frontA.id, role: 'FRONT_DESK' });
    try {
      expect((await loggingApp.inject({ method: 'GET', url: `/v1/intake/public/${token}` })).statusCode).toBe(200);
      expect((await loggingApp.inject({ method: 'POST', url: `/v1/intake/public/${token}/sections`, payload: { sectionType: 'demographics', data: {} } })).statusCode).toBe(422);
      expect((await loggingApp.inject({ method: 'POST', url: `/v1/intake/public/${token}/sections`, payload: { sectionType: 'demographics', data: { firstName: 'Log', lastName: 'Patient', email: 'log@example.test' } } })).statusCode).toBe(200);

      const removeFault = await installAuditFailure(t.id, "NEW.action = 'intake.packet.submitted'");
      expect((await loggingApp.inject({ method: 'POST', url: `/v1/intake/public/${token}/submit` })).statusCode).toBe(500);
      await removeFault();

      expect((await loggingApp.inject({ method: 'POST', url: `/v1/intake/public/${token}/submit` })).statusCode).toBe(200);
      expect((await loggingApp.inject({ method: 'GET', url: `/v1/intake/public/${token}` })).statusCode).toBe(200);
      expect((await loggingApp.inject({ method: 'POST', url: `/v1/intake/public/${token}/sections`, payload: { sectionType: 'demographics', data: { firstName: 'Changed', lastName: 'Patient', email: 'changed@example.test' } } })).statusCode).toBe(409);
    } finally {
      await loggingApp.close();
    }
    const output = lines.join('');
    expect(output).not.toContain(token);
    expect(output).not.toContain(hashIntakeToken(token));
    expect(output).toContain('/v1/intake/public/REDACTED');
    for (const statusCode of [200, 409, 422, 500]) expect(output).toContain(`"statusCode":${statusCode}`);
  }, 30_000);
});

async function installAuditFailure(tenantId: string, condition: string) {
  const suffix = randomUUID().replaceAll('-', '');
  const functionName = `test_intake_audit_fail_fn_${suffix}`;
  const triggerName = `test_intake_audit_fail_trg_${suffix}`;
  await db.$executeRawUnsafe(`
    CREATE FUNCTION public."${functionName}"() RETURNS trigger
    LANGUAGE plpgsql AS $fn$
    BEGIN
      IF NEW."tenantId" = '${tenantId}'::uuid AND (${condition}) THEN
        RAISE EXCEPTION 'injected mandatory public intake audit failure';
      END IF;
      RETURN NEW;
    END
    $fn$
  `);
  await db.$executeRawUnsafe(`CREATE TRIGGER "${triggerName}" BEFORE INSERT ON public."AuditEvent" FOR EACH ROW EXECUTE FUNCTION public."${functionName}"()`);
  const remove = async () => {
    await db.$executeRawUnsafe(`DROP TRIGGER IF EXISTS "${triggerName}" ON public."AuditEvent"`);
    await db.$executeRawUnsafe(`DROP FUNCTION IF EXISTS public."${functionName}"()`);
  };
  databaseCleanup.push(remove);
  return async () => { await remove(); databaseCleanup.pop(); };
}

describe('authenticated intake authorization and branch boundaries', () => {
  it('uses dedicated read/write permissions, scopes every packet surface, and audits reads', async () => {
    const t = await makeTenant();
    const packetA = await makePacket(t.id, t.patientA.id, t.appointmentA.id);
    const packetB = await makePacket(t.id, t.patientB.id, t.appointmentB.id);

    const providerRead = await app.inject({ method: 'GET', url: '/v1/intake/packets', headers: headers(t, t.users.providerA) });
    expect(providerRead.statusCode).toBe(200);
    expect(providerRead.json().map((row: { intakePacketId: string }) => row.intakePacketId)).toEqual([packetA.id]);
    expect(await db.auditEvent.findFirst({ where: { tenantId: t.id, actorUserId: t.users.providerA.id, action: 'intake.packets.read' } })).not.toBeNull();

    const providerWrite = await app.inject({ method: 'POST', url: '/v1/intake/packets', headers: headers(t, t.users.providerA), payload: { patientId: t.patientA.id, issueToken: false } });
    expect(providerWrite.statusCode).toBe(403);
    expect(providerWrite.json()).toMatchObject({ error: 'insufficient_permission', permission: 'intake:write' });

    const auditorRead = await app.inject({ method: 'GET', url: '/v1/intake/packets', headers: headers(t, t.users.auditor) });
    expect(auditorRead.statusCode).toBe(403);
    expect(auditorRead.json()).toMatchObject({ error: 'insufficient_permission', permission: 'intake:read' });

    const crossPacket = await app.inject({ method: 'GET', url: `/v1/intake/packets/${packetB.id}`, headers: headers(t, t.users.frontA) });
    expect(crossPacket.statusCode).toBe(403);
    const crossAppointment = await app.inject({ method: 'GET', url: `/v1/intake/appointment/${t.appointmentB.id}`, headers: headers(t, t.users.frontA) });
    expect(crossAppointment.statusCode).toBe(403);
    const crossReview = await app.inject({ method: 'PATCH', url: `/v1/intake/packets/${packetB.id}/review`, headers: headers(t, t.users.frontA), payload: { action: 'approve', expectedUpdatedAt: packetB.updatedAt.toISOString() } });
    expect(crossReview.statusCode).toBe(403);
    expect((await db.patientIntakePacket.findUniqueOrThrow({ where: { id: packetB.id } })).status).toBe('sent');

    const crossCreate = await app.inject({ method: 'POST', url: '/v1/intake/packets', headers: headers(t, t.users.frontA), payload: { appointmentId: t.appointmentB.id, issueToken: false } });
    expect(crossCreate.statusCode).toBe(403);
    const ownCreate = await app.inject({ method: 'POST', url: '/v1/intake/packets', headers: headers(t, t.users.frontA), payload: { patientId: t.patientA.id, issueToken: false } });
    expect(ownCreate.statusCode).toBe(201);
  });
});

describe('versioned intake acknowledgements', () => {
  it('requires accepted:true and the exact approved identifier, then persists canonical evidence', async () => {
    const t = await makeTenant();
    const account = await db.patientPortalAccount.create({ data: { tenantId: t.id, patientId: t.patientA.id, status: 'active', email: `portal-${t.id.slice(0, 8)}@intake.test` } });
    const packet = await makePacket(t.id, t.patientA.id, t.appointmentA.id, ['payment_policy', 'estimate_acknowledgement']);
    const portalHeaders = { authorization: `Bearer ${await issuePortalSession(app, account, db)}` };

    const view = await app.inject({ method: 'GET', url: `/v1/portal/intake/${packet.id}`, headers: portalHeaders });
    expect(view.statusCode).toBe(200);
    const sections = view.json().sections as Array<{ sectionType: string; acknowledgement: { id: string; version: string; text: string; contentHash: string } | null }>;

    for (const sectionType of ['payment_policy', 'estimate_acknowledgement'] as const) {
      const acknowledgement = sections.find(row => row.sectionType === sectionType)?.acknowledgement;
      expect(acknowledgement).toEqual(INTAKE_ACKNOWLEDGEMENTS[sectionType]);
      const url = `/v1/portal/intake/${packet.id}/sections`;

      const omitted = await app.inject({ method: 'POST', url, headers: portalHeaders, payload: { sectionType, data: { acknowledgementId: acknowledgement!.id } } });
      expect(omitted.statusCode).toBe(422);
      const declined = await app.inject({ method: 'POST', url, headers: portalHeaders, payload: { sectionType, data: { accepted: false, acknowledgementId: acknowledgement!.id } } });
      expect(declined.statusCode).toBe(422);
      const stale = await app.inject({ method: 'POST', url, headers: portalHeaders, payload: { sectionType, data: { accepted: true, acknowledgementId: `${sectionType}:obsolete` } } });
      expect(stale.statusCode).toBe(422);
      expect(await db.patientConsentRecord.count({ where: { tenantId: t.id, packetId: packet.id, consentType: sectionType } })).toBe(0);

      const unknown = await app.inject({ method: 'POST', url, headers: portalHeaders, payload: { sectionType, data: { accepted: true, acknowledgementId: acknowledgement!.id, consentText: 'client-controlled text' } } });
      expect(unknown.statusCode).toBe(422);
      const accepted = await app.inject({ method: 'POST', url, headers: portalHeaders, payload: { sectionType, data: { accepted: true, acknowledgementId: acknowledgement!.id } } });
      expect(accepted.statusCode).toBe(200);
      const evidence = await db.patientConsentRecord.findFirstOrThrow({ where: { tenantId: t.id, packetId: packet.id, consentType: sectionType } });
      expect(evidence).toMatchObject({ status: 'accepted', version: acknowledgement!.version, consentTextSnapshot: acknowledgement!.text });
      const stored = await db.patientIntakeSection.findFirstOrThrow({ where: { packetId: packet.id, sectionType } });
      expect(stored.data).toEqual({ accepted: true, acknowledgementId: acknowledgement!.id, version: acknowledgement!.version, contentHash: acknowledgement!.contentHash });
    }
  });
});

describe('public intake mandatory audit durability', () => {
  it('fails closed on a public packet read when access audit persistence fails, then succeeds on retry', async () => {
    const t = await makeTenant();
    const packet = await makePacket(t.id, t.patientA.id, t.appointmentA.id);
    const token = await runWithTenantContext(t.id, () => issueIntakeToken(t.id, packet.id), { id: t.users.frontA.id, role: 'FRONT_DESK' });
    const removeFault = await installAuditFailure(t.id, "NEW.action = 'intake.public_token.used'");

    const failed = await app.inject({ method: 'GET', url: `/v1/intake/public/${token}` });
    expect(failed.statusCode).toBe(500);
    expect(await db.auditEvent.count({ where: { tenantId: t.id, action: 'intake.public_token.used', resourceId: packet.id } })).toBe(0);

    await removeFault();
    const retry = await app.inject({ method: 'GET', url: `/v1/intake/public/${token}` });
    expect(retry.statusCode).toBe(200);
    expect(await db.auditEvent.count({ where: { tenantId: t.id, action: 'intake.public_token.used', resourceId: packet.id } })).toBe(1);
  });

  it('rolls back public submission when the public submission audit fails, then processes the same token once', async () => {
    const t = await makeTenant();
    const packet = await makePacket(t.id, t.patientA.id, t.appointmentA.id);
    const token = await runWithTenantContext(t.id, () => issueIntakeToken(t.id, packet.id), { id: t.users.frontA.id, role: 'FRONT_DESK' });
    const before = await db.patientIntakePacket.findUniqueOrThrow({ where: { id: packet.id } });
    const removeFault = await installAuditFailure(t.id, "NEW.action = 'intake.packet.submitted' AND NEW.metadata->>'source' = 'public_token'");

    const failed = await app.inject({ method: 'POST', url: `/v1/intake/public/${token}/submit` });
    expect(failed.statusCode).toBe(500);
    const rolledBack = await db.patientIntakePacket.findUniqueOrThrow({ where: { id: packet.id } });
    expect(rolledBack.status).toBe(before.status);
    expect(rolledBack.submittedAt).toBeNull();
    expect(await db.auditEvent.count({ where: { tenantId: t.id, action: 'intake.packet.submitted', resourceId: packet.id } })).toBe(0);

    await removeFault();
    const retry = await app.inject({ method: 'POST', url: `/v1/intake/public/${token}/submit` });
    expect(retry.statusCode).toBe(200);
    expect(retry.json()).toMatchObject({ submitted: true, alreadySubmitted: false });
    expect((await db.patientIntakePacket.findUniqueOrThrow({ where: { id: packet.id } })).submittedAt).not.toBeNull();
    expect(await db.auditEvent.count({ where: { tenantId: t.id, action: 'intake.packet.submitted', resourceId: packet.id } })).toBe(2);
  });
});

describe('intake lifecycle, concurrency, and immutable revisions', () => {
  const validDemographics = { firstName: 'Pat', lastName: 'Roe', email: 'pat@example.test' };
  const validCommunication = { sms: true, email: false, voice: false, acknowledged: true };

  it('reconciles payer-only insurance input instead of silently dropping accepted data', async () => {
    const t = await makeTenant();
    const packet = await makePacket(t.id, t.patientA.id, t.appointmentA.id, ['insurance']);
    const token = await runWithTenantContext(t.id, () => issueIntakeToken(t.id, packet.id), { id: t.users.frontA.id, role: 'FRONT_DESK' });
    const response = await app.inject({
      method: 'POST', url: `/v1/intake/public/${token}/sections`,
      payload: { sectionType: 'insurance', data: { payerName: 'Example Health', memberId: 'MEM-100' } },
    });
    expect(response.statusCode).toBe(200);
    expect(await db.patientInsurancePolicy.findFirst({ where: { tenantId: t.id, patientId: t.patientA.id, memberId: 'MEM-100' } })).toMatchObject({
      planName: 'Example Health', verificationStatus: 'needs_review',
    });
  });

  it('accepts the real strict portal payload, returns saved values, allows correction, then freezes at submit', async () => {
    const t = await makeTenant();
    const account = await db.patientPortalAccount.create({ data: { tenantId: t.id, patientId: t.patientA.id, status: 'active', email: `strict-${t.id.slice(0, 8)}@intake.test` } });
    const packet = await makePacket(t.id, t.patientA.id, t.appointmentA.id, ['communication_consent', 'insurance_card']);
    const portalHeaders = { authorization: `Bearer ${await issuePortalSession(app, account, db)}` };
    const url = `/v1/portal/intake/${packet.id}/sections`;

    const communication = await app.inject({ method: 'POST', url, headers: portalHeaders, payload: {
      sectionType: 'communication_consent', data: { sms: true, email: false, voice: false, acknowledged: true },
    } });
    expect(communication.statusCode).toBe(200);
    expect(communication.json().sections.find((row: { sectionType: string }) => row.sectionType === 'communication_consent').data).toEqual(validCommunication);
    expect(communication.json().sections.find((row: { sectionType: string }) => row.sectionType === 'communication_consent').acknowledgement).toEqual(INTAKE_ACKNOWLEDGEMENTS.communication_consent);
    const firstEvidence = await db.patientConsentRecord.findMany({ where: { tenantId: t.id, packetId: packet.id, consentType: { in: ['communication_sms', 'communication_email', 'communication_voice'] } }, orderBy: { consentType: 'asc' } });
    expect(firstEvidence).toHaveLength(3);
    for (const evidence of firstEvidence) {
      expect(evidence).toMatchObject({
        templateId: INTAKE_ACKNOWLEDGEMENTS.communication_consent.id,
        version: INTAKE_ACKNOWLEDGEMENTS.communication_consent.version,
        contentHash: INTAKE_ACKNOWLEDGEMENTS.communication_consent.contentHash,
        consentTextSnapshot: INTAKE_ACKNOWLEDGEMENTS.communication_consent.text,
        purpose: 'healthcare_operations', jurisdiction: 'US',
      });
      if (evidence.consentType === 'communication_sms') {
        expect(evidence.status).toBe('accepted'); expect(evidence.acceptedAt).not.toBeNull(); expect(evidence.revokedAt).toBeNull();
      } else {
        expect(evidence.status).toBe('declined'); expect(evidence.acceptedAt).toBeNull(); expect(evidence.revokedAt).not.toBeNull();
      }
    }
    await expect(db.patientConsentRecord.update({ where: { id: firstEvidence[0]!.id }, data: { purpose: 'marketing' } })).rejects.toThrow();
    await expect(db.patientConsentRecord.delete({ where: { id: firstEvidence[0]!.id } })).rejects.toThrow();
    const card = await app.inject({ method: 'POST', url, headers: portalHeaders, payload: {
      sectionType: 'insurance_card', data: { hasFront: true, hasBack: false },
    } });
    expect(card.statusCode).toBe(200);
    expect(card.json().sections.find((row: { sectionType: string }) => row.sectionType === 'insurance_card').data).toEqual({ hasFront: true, hasBack: false });

    const corrected = await app.inject({ method: 'POST', url, headers: portalHeaders, payload: {
      sectionType: 'communication_consent', data: { sms: false, email: true, voice: false, acknowledged: true },
    } });
    expect(corrected.statusCode).toBe(200);
    expect(corrected.json().sections.find((row: { sectionType: string }) => row.sectionType === 'communication_consent').data).toMatchObject({ sms: false, email: true });
    expect(await db.patientConsentRecord.count({ where: { tenantId: t.id, packetId: packet.id, consentType: 'communication_sms' } })).toBe(2);
    expect(await db.patientConsentRecord.count({ where: { tenantId: t.id, packetId: packet.id, consentType: 'communication_email' } })).toBe(2);
    expect(await db.patientConsentRecord.count({ where: { tenantId: t.id, packetId: packet.id, consentType: 'communication_voice' } })).toBe(1);
    expect((await app.inject({ method: 'POST', url: `/v1/portal/intake/${packet.id}/submit`, headers: portalHeaders })).statusCode).toBe(200);
    expect((await app.inject({ method: 'POST', url, headers: portalHeaders, payload: {
      sectionType: 'insurance_card', data: { hasFront: true, hasBack: true },
    } })).statusCode).toBe(409);
  });

  it('creates versioned hashed consent evidence and keeps that evidence immutable', async () => {
    const t = await makeTenant();
    const packet = await makePacket(t.id, t.patientA.id, t.appointmentA.id, ['consent_forms', 'custom']);
    const token = await runWithTenantContext(t.id, () => issueIntakeToken(t.id, packet.id), { id: t.users.frontA.id, role: 'FRONT_DESK' });
    const view = await app.inject({ method: 'GET', url: `/v1/intake/public/${token}` });
    const template = view.json().sections.find((row: { sectionType: string }) => row.sectionType === 'consent_forms').acknowledgement;
    expect(template).toEqual(INTAKE_ACKNOWLEDGEMENTS.consent_forms);
    const accepted = await app.inject({ method: 'POST', url: `/v1/intake/public/${token}/sections`, payload: {
      sectionType: 'consent_forms', data: { accepted: true, acknowledgementId: template.id },
    } });
    expect(accepted.statusCode).toBe(200);
    const evidence = await db.patientConsentRecord.findFirstOrThrow({ where: { packetId: packet.id, consentType: 'consent_forms' } });
    expect(evidence).toMatchObject({ templateId: template.id, version: template.version, contentHash: template.contentHash, consentTextSnapshot: template.text, status: 'accepted' });
    await expect(db.patientConsentRecord.update({ where: { id: evidence.id }, data: { status: 'declined' } })).rejects.toThrow();
    await expect(db.patientConsentRecord.delete({ where: { id: evidence.id } })).rejects.toThrow();
    const custom = await app.inject({ method: 'POST', url: `/v1/intake/public/${token}/sections`, payload: { sectionType: 'custom', data: { accepted: true } } });
    expect(custom.statusCode).toBe(422);
  });

  it('blocks zero-readiness approval and requires a privileged, exact, audited gap override', async () => {
    const t = await makeTenant();
    const packet = await makePacket(t.id, t.patientA.id, t.appointmentA.id, ['demographics']);
    const token = await runWithTenantContext(t.id, () => issueIntakeToken(t.id, packet.id), { id: t.users.frontA.id, role: 'FRONT_DESK' });
    const submit = await app.inject({ method: 'POST', url: `/v1/intake/public/${token}/submit` });
    expect(submit.json()).toMatchObject({ status: 'needs_review' });
    const current = await db.patientIntakePacket.findUniqueOrThrow({ where: { id: packet.id } });
    const override = {
      reasonCode: 'patient_unable', reason: 'Patient could not provide the required details during intake.',
      gaps: [{ sectionType: 'demographics', disposition: 'deferred_to_visit', reason: 'Front desk will collect this information during check-in.' }],
    };
    const denied = await app.inject({ method: 'PATCH', url: `/v1/intake/packets/${packet.id}/review`, headers: headers(t, t.users.frontA), payload: { action: 'approve', expectedUpdatedAt: current.updatedAt.toISOString() } });
    expect(denied.statusCode).toBe(409);
    expect(denied.json()).toMatchObject({ error: 'intake_incomplete', readinessScore: 0, unresolvedRequiredSections: ['demographics'] });
    const forbidden = await app.inject({ method: 'PATCH', url: `/v1/intake/packets/${packet.id}/review`, headers: headers(t, t.users.frontA), payload: { action: 'approve', expectedUpdatedAt: current.updatedAt.toISOString(), override } });
    expect(forbidden.statusCode).toBe(403);
    const approved = await app.inject({ method: 'PATCH', url: `/v1/intake/packets/${packet.id}/review`, headers: headers(t, t.users.managerA), payload: { action: 'approve', expectedUpdatedAt: current.updatedAt.toISOString(), override } });
    expect(approved.statusCode).toBe(200);
    expect(approved.json()).toMatchObject({ status: 'approved', readinessScore: 100, unresolvedRequiredSections: [] });
    expect(await db.patientIntakeSection.findFirst({ where: { packetId: packet.id, sectionType: 'demographics' } })).toMatchObject({ status: 'waived', gapDisposition: 'deferred_to_visit', waivedByUserId: t.users.managerA.id });
    const audit = await db.auditEvent.findFirstOrThrow({ where: { tenantId: t.id, resourceId: packet.id, action: 'intake.packet.reviewed' }, orderBy: { occurredAt: 'desc' } });
    expect(JSON.stringify(audit.metadata)).not.toContain(override.reason);
    expect(audit.metadata).toMatchObject({ override: { reasonCode: 'patient_unable' } });
  });

  it('requires all planned sections unless a section is explicitly optional', async () => {
    const t = await makeTenant();
    const packet = await db.patientIntakePacket.create({ data: {
      tenantId: t.id, patientId: t.patientA.id, appointmentId: t.appointmentA.id, status: 'sent', source: 'staff',
      sections: { create: [
        { tenantId: t.id, sectionType: 'demographics', status: 'completed', required: true, data: validDemographics, completedAt: new Date() },
        { tenantId: t.id, sectionType: 'insurance', status: 'pending', required: true },
        { tenantId: t.id, sectionType: 'photo_id', status: 'pending', required: false },
      ] },
    } });
    const token = await runWithTenantContext(t.id, () => issueIntakeToken(t.id, packet.id), { id: t.users.frontA.id, role: 'FRONT_DESK' });
    const first = await app.inject({ method: 'POST', url: `/v1/intake/public/${token}/submit` });
    expect(first.json()).toMatchObject({ status: 'needs_review' });
    expect((await db.patientIntakePacket.findUniqueOrThrow({ where: { id: packet.id } })).readinessScore).toBe(50);

    const optionalPacket = await db.patientIntakePacket.create({ data: {
      tenantId: t.id, patientId: t.patientB.id, appointmentId: t.appointmentB.id, status: 'sent', source: 'staff',
      sections: { create: [
        { tenantId: t.id, sectionType: 'demographics', status: 'completed', required: true, data: validDemographics, completedAt: new Date() },
        { tenantId: t.id, sectionType: 'photo_id', status: 'pending', required: false },
      ] },
    } });
    const optionalToken = await runWithTenantContext(t.id, () => issueIntakeToken(t.id, optionalPacket.id), { id: t.users.managerA.id, role: 'MANAGER' });
    expect((await app.inject({ method: 'POST', url: `/v1/intake/public/${optionalToken}/submit` })).json()).toMatchObject({ status: 'submitted' });
    expect((await db.patientIntakePacket.findUniqueOrThrow({ where: { id: optionalPacket.id } })).readinessScore).toBe(100);
  });

  it('rejects empty, unknown, and wrong-typed sections without completing them', async () => {
    const t = await makeTenant();
    const packet = await makePacket(t.id, t.patientA.id, t.appointmentA.id, ['demographics']);
    const token = await runWithTenantContext(t.id, () => issueIntakeToken(t.id, packet.id), { id: t.users.frontA.id, role: 'FRONT_DESK' });
    for (const data of [{}, { ...validDemographics, unknownClinicalFact: 'x' }, { ...validDemographics, phone: 555 }]) {
      const response = await app.inject({ method: 'POST', url: `/v1/intake/public/${token}/sections`, payload: { sectionType: 'demographics', data } });
      expect(response.statusCode).toBe(422);
      expect(response.json()).toMatchObject({ error: 'intake_section_invalid' });
      expect(response.json().fieldErrors.length).toBeGreaterThan(0);
    }
    expect(await db.patientIntakeSection.findFirstOrThrow({ where: { packetId: packet.id, sectionType: 'demographics' } })).toMatchObject({ status: 'pending', data: null });
  });

  it('freezes the public token at submit while preserving final-state reads and idempotent replay', async () => {
    const t = await makeTenant();
    const account = await db.patientPortalAccount.create({ data: { tenantId: t.id, patientId: t.patientA.id, status: 'active', email: `final-${t.id.slice(0, 8)}@intake.test` } });
    const portalHeaders = { authorization: `Bearer ${await issuePortalSession(app, account, db)}` };
    const packet = await makePacket(t.id, t.patientA.id, t.appointmentA.id, ['demographics', 'communication_consent', 'pre_visit_checklist']);
    const token = await runWithTenantContext(t.id, () => issueIntakeToken(t.id, packet.id), { id: t.users.frontA.id, role: 'FRONT_DESK' });
    for (const [sectionType, data] of [
      ['demographics', validDemographics], ['communication_consent', validCommunication], ['pre_visit_checklist', { accepted: true }],
    ] as const) {
      expect((await app.inject({ method: 'POST', url: `/v1/intake/public/${token}/sections`, payload: { sectionType, data } })).statusCode).toBe(200);
    }
    const submit = await app.inject({ method: 'POST', url: `/v1/intake/public/${token}/submit` });
    expect(submit.statusCode).toBe(200);
    expect(submit.json()).toMatchObject({ status: 'submitted', alreadySubmitted: false });
    const mutation = await app.inject({ method: 'POST', url: `/v1/intake/public/${token}/sections`, payload: { sectionType: 'demographics', data: { ...validDemographics, firstName: 'Changed' } } });
    expect(mutation.statusCode).toBe(409);
    expect(mutation.json()).toMatchObject({ error: 'intake_read_only' });
    const finalView = await app.inject({ method: 'GET', url: `/v1/intake/public/${token}` });
    expect(finalView.statusCode).toBe(200);
    expect(finalView.json()).toEqual({ status: 'submitted', editable: false, finalMessage: 'Your intake was submitted and is waiting for clinic review.' });
    expect(JSON.stringify(finalView.json())).not.toContain(validDemographics.email);
    const portalSelfView = await app.inject({ method: 'GET', url: `/v1/portal/intake/${packet.id}`, headers: portalHeaders });
    expect(portalSelfView.statusCode).toBe(200);
    expect(portalSelfView.json()).toMatchObject({ status: 'submitted', editable: false, readinessScore: 100 });
    expect(portalSelfView.json().sections.find((row: { sectionType: string }) => row.sectionType === 'demographics').data).toEqual(validDemographics);
    const replay = await app.inject({ method: 'POST', url: `/v1/intake/public/${token}/submit` });
    expect(replay.statusCode).toBe(200);
    expect(replay.json()).toMatchObject({ alreadySubmitted: true });
  });

  it('serializes parallel packet generation and deterministically reuses one active target', async () => {
    const t = await makeTenant();
    const responses = await Promise.all(Array.from({ length: 8 }, () => app.inject({
      method: 'POST', url: '/v1/intake/packets', headers: headers(t, t.users.frontA),
      payload: { patientId: t.patientA.id, issueToken: false, force: true },
    })));
    expect(responses.every(response => [200, 201].includes(response.statusCode))).toBe(true);
    const ids = new Set(responses.map(response => response.json().intakePacketId));
    expect(ids.size).toBe(1);
    expect(responses.filter(response => response.statusCode === 201)).toHaveLength(1);
    expect(await db.patientIntakePacket.count({ where: { tenantId: t.id, patientId: t.patientA.id, appointmentId: null, appointmentRequestId: null, status: { in: ['draft', 'sent', 'in_progress', 'submitted', 'needs_review'] } } })).toBe(1);
  });

  it('requires a fresh staff version for review and rolls review back with its audit', async () => {
    const t = await makeTenant();
    const packet = await db.patientIntakePacket.create({ data: {
      tenantId: t.id, patientId: t.patientA.id, appointmentId: t.appointmentA.id, status: 'draft', source: 'staff',
      readinessScore: 100,
      sections: { create: [{ tenantId: t.id, sectionType: 'demographics', status: 'completed', required: true, data: validDemographics, completedAt: new Date() }] },
    } });
    await db.patientIntakePacket.update({ where: { id: packet.id }, data: { status: 'submitted', submittedAt: new Date() } });
    const first = await app.inject({ method: 'GET', url: `/v1/intake/packets/${packet.id}`, headers: headers(t, t.users.frontA) });
    const expectedUpdatedAt = first.json().updatedAt as string;
    const needsReview = await app.inject({ method: 'PATCH', url: `/v1/intake/packets/${packet.id}/review`, headers: headers(t, t.users.frontA), payload: { action: 'needs_review', expectedUpdatedAt } });
    expect(needsReview.statusCode).toBe(200);
    const stale = await app.inject({ method: 'PATCH', url: `/v1/intake/packets/${packet.id}/review`, headers: headers(t, t.users.frontA), payload: { action: 'approve', expectedUpdatedAt } });
    expect(stale.statusCode).toBe(409);
    expect(stale.json()).toMatchObject({ error: 'intake_version_conflict' });

    const current = await db.patientIntakePacket.findUniqueOrThrow({ where: { id: packet.id } });
    const removeFault = await installAuditFailure(t.id, "NEW.action = 'intake.packet.reviewed'");
    const failed = await app.inject({ method: 'PATCH', url: `/v1/intake/packets/${packet.id}/review`, headers: headers(t, t.users.frontA), payload: { action: 'approve', expectedUpdatedAt: current.updatedAt.toISOString() } });
    expect(failed.statusCode).toBe(500);
    expect((await db.patientIntakePacket.findUniqueOrThrow({ where: { id: packet.id } })).status).toBe('needs_review');
    await removeFault();
  });

  it('creates one correction revision, leaves the submitted revision read-only, and rejects expired tokens', async () => {
    const t = await makeTenant();
    const prior = await db.patientIntakePacket.create({
      data: { tenantId: t.id, patientId: t.patientA.id, appointmentId: t.appointmentA.id, status: 'draft', source: 'staff', submittedAt: new Date(), sections: { create: [{ tenantId: t.id, sectionType: 'demographics', status: 'completed', data: validDemographics }] } },
    });
    await db.patientIntakePacket.update({ where: { id: prior.id }, data: { status: 'submitted' } });
    const priorToken = await db.patientIntakePacket.update({ where: { id: prior.id }, data: { publicTokenHash: null } }).then(() => runWithTenantContext(t.id, async () => {
      // Submitted packets cannot rotate tokens; install one directly to model
      // the still-valid token issued before submission.
      const { newIntakeToken } = await import('../lib/intake');
      const issued = newIntakeToken();
      await db.patientIntakePacket.update({ where: { id: prior.id }, data: { publicTokenHash: issued.hash, tokenExpiresAt: new Date(Date.now() + 60_000) } });
      return issued.token;
    }, { id: t.users.frontA.id, role: 'FRONT_DESK' }));
    const [a, b] = await Promise.all([
      app.inject({ method: 'POST', url: `/v1/intake/packets/${prior.id}/reopen`, headers: headers(t, t.users.frontA) }),
      app.inject({ method: 'POST', url: `/v1/intake/packets/${prior.id}/reopen`, headers: headers(t, t.users.frontA) }),
    ]);
    expect([a.statusCode, b.statusCode].every(code => [200, 201].includes(code))).toBe(true);
    expect(new Set([a.json().intakePacketId, b.json().intakePacketId]).size).toBe(1);
    const revision = await db.patientIntakePacket.findUniqueOrThrow({ where: { id: a.json().intakePacketId } });
    expect(revision).toMatchObject({ revision: 2, reopenedFromPacketId: prior.id, status: 'sent' });
    expect((await db.patientIntakePacket.findUniqueOrThrow({ where: { id: prior.id } })).status).toBe('rejected');
    const oldView = await app.inject({ method: 'GET', url: `/v1/intake/public/${priorToken}` });
    expect(oldView.statusCode).toBe(200);
    expect(oldView.json()).toMatchObject({ status: 'rejected', editable: false });
    await db.patientIntakePacket.update({ where: { id: revision.id }, data: { tokenExpiresAt: new Date(Date.now() - 1) } });
    const rawToken = (a.json().publicToken ?? b.json().publicToken) as string;
    expect((await app.inject({ method: 'GET', url: `/v1/intake/public/${rawToken}` })).statusCode).toBe(404);
  });

  it('recovers a migration-invalidated correction only through governed token rotation', async () => {
    const t = await makeTenant();
    const packet = await db.patientIntakePacket.create({
      data: {
        tenantId: t.id, patientId: t.patientA.id, appointmentId: t.appointmentA.id,
        status: 'draft', source: 'migration_repair', metadata: {
          repairedByRevisionHistoryMigration: true,
          secureLinkReissueRequired: true,
          pre0820Status: 'sent',
        },
      },
    });

    const before = await app.inject({ method: 'GET', url: `/v1/intake/packets/${packet.id}`, headers: headers(t, t.users.frontA) });
    expect(before.statusCode).toBe(200);
    expect(before.json()).toMatchObject({ status: 'draft', secureLinkReissueRequired: true });

    const rotated = await app.inject({ method: 'POST', url: `/v1/intake/packets/${packet.id}/resend`, headers: headers(t, t.users.frontA) });
    expect(rotated.statusCode).toBe(200);
    expect(rotated.json().publicToken).toEqual(expect.any(String));
    const persisted = await db.patientIntakePacket.findUniqueOrThrow({ where: { id: packet.id } });
    expect(persisted.status).toBe('sent');
    expect(persisted.publicTokenHash).toBe(hashIntakeToken(rotated.json().publicToken));
    expect((persisted.metadata as Record<string, unknown>).secureLinkReissueRequired).toBe(false);
    const audit = await db.auditEvent.findFirstOrThrow({ where: { tenantId: t.id, resourceId: packet.id, action: 'intake.public_token.generated' }, orderBy: { occurredAt: 'desc' } });
    expect(audit.metadata).toMatchObject({ migrationRecovery: true });
  });

  it('enforces revision uniqueness and final-state guards for inserted or mutated child evidence', async () => {
    const t = await makeTenant();
    const packet = await db.patientIntakePacket.create({ data: {
      tenantId: t.id, patientId: t.patientA.id, appointmentId: t.appointmentA.id, status: 'draft', source: 'staff', revision: 1,
      sections: { create: [{ tenantId: t.id, sectionType: 'demographics', status: 'completed', data: validDemographics }] },
      documents: { create: [{ tenantId: t.id, documentType: 'photo_id', status: 'metadata_only' }] },
      consentRecords: { create: [{ tenantId: t.id, patientId: t.patientA.id, consentType: 'pre_visit_checklist', status: 'accepted', version: 'v1' }] },
    } });
    await db.patientIntakePacket.update({ where: { id: packet.id }, data: { status: 'submitted', submittedAt: new Date() } });
    await expect(db.patientIntakeSection.create({ data: { tenantId: t.id, packetId: packet.id, sectionType: 'photo_id' } })).rejects.toThrow();
    await expect(db.patientIntakeDocument.create({ data: { tenantId: t.id, packetId: packet.id, documentType: 'insurance_card_front' } })).rejects.toThrow();
    await expect(db.patientConsentRecord.create({ data: { tenantId: t.id, packetId: packet.id, patientId: t.patientA.id, consentType: 'late', status: 'accepted' } })).rejects.toThrow();
    const document = await db.patientIntakeDocument.findFirstOrThrow({ where: { packetId: packet.id } });
    await expect(db.patientIntakeDocument.update({ where: { id: document.id }, data: { status: 'uploaded' } })).rejects.toThrow();

    await db.patientIntakePacket.create({ data: { tenantId: t.id, patientId: t.patientA.id, appointmentId: t.appointmentA.id, status: 'rejected', source: 'staff', revision: 2 } });
    await expect(db.patientIntakePacket.create({ data: { tenantId: t.id, patientId: t.patientA.id, appointmentId: t.appointmentA.id, status: 'rejected', source: 'staff', revision: 2 } })).rejects.toThrow();
  });
});
