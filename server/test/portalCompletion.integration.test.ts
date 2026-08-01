import 'dotenv/config';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';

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
const { issuePortalSession, createMagicToken } = await import('../lib/portalAuth');
const { recomputeEntitlements } = await import('../lib/entitlements');

let app: FastifyInstance;
const tenantIds: string[] = [];

async function fixture() {
  const tenantId = randomUUID();
  tenantIds.push(tenantId);
  await db.tenant.create({ data: { id: tenantId, name: 'Portal completion', slug: `portal-${tenantId.slice(0, 8)}`, status: 'active' } });
  const plan = await db.subscriptionPlan.findUniqueOrThrow({ where: { key: 'enterprise' } });
  await db.tenantSubscription.create({ data: { tenantId, planId: plan.id, status: 'ACTIVE', startedAt: new Date() } });
  await recomputeEntitlements(tenantId, db);
  const branch = await db.branch.create({ data: { tenantId, name: 'Portal branch', location: 'Synthetic', timezone: 'UTC' } });
  const patient = await db.patient.create({ data: { tenantId, branchId: branch.id, firstName: 'Portal', lastName: 'Patient', email: `patient-${tenantId.slice(0, 8)}@portal.test`, phone: '+15550102020', dateOfBirth: new Date('1990-01-01T00:00:00.000Z'), lifecycleStage: 'ACTIVE' } });
  const other = await db.patient.create({ data: { tenantId, branchId: branch.id, firstName: 'Other', lastName: 'Patient', lifecycleStage: 'ACTIVE' } });
  const account = await db.patientPortalAccount.create({ data: { tenantId, patientId: patient.id, email: patient.email, phone: patient.phone, status: 'active' } });
  const token = await issuePortalSession(app, account, db);
  return { tenantId, branchId: branch.id, patient, other, account, token, headers: { authorization: `Bearer ${token}` } };
}

beforeAll(async () => { app = await buildApp(); }, 60_000);
afterAll(async () => {
  for (const tenantId of tenantIds) await db.tenant.delete({ where: { id: tenantId } }).catch(() => undefined);
  await app.close();
  await db.$disconnect();
});

describe('patient portal completion boundaries', () => {
  it('revalidates exclusive contact ownership at redemption and invalidates ambiguous outstanding links', async () => {
    const f = await fixture();
    const magic = createMagicToken();
    await db.patientPortalToken.create({ data: {
      tenantId: f.tenantId,
      accountId: f.account.id,
      tokenHash: magic.hash,
      type: 'magic_login',
      expiresAt: new Date(Date.now() + 60_000),
    } });
    const sessionCountBefore = await db.patientPortalToken.count({ where: { accountId: f.account.id, type: 'session' } });

    // The destination became ambiguous after issuance but before redemption.
    await db.patient.update({ where: { id: f.other.id }, data: { email: ` ${f.account.email!.toUpperCase()} ` } });
    const response = await app.inject({ method: 'POST', url: '/v1/portal/auth/verify', payload: { token: magic.raw } });

    expect(response.statusCode).toBe(401);
    expect(response.json().error).toBe('invalid_token');
    expect(await db.patientPortalToken.count({ where: { accountId: f.account.id, type: 'session' } })).toBe(sessionCountBefore);
    expect((await db.patientPortalToken.findFirstOrThrow({ where: { tokenHash: magic.hash } })).usedAt).not.toBeNull();
    expect(await db.auditEvent.count({ where: { tenantId: f.tenantId, action: 'portal.login.identity_changed', resourceId: f.account.id } })).toBe(1);
  });

  it('does not issue a request-link credential when a contact ambiguously maps to multiple portal accounts', async () => {
    const f = await fixture();
    await db.patientPortalAccount.create({ data: { tenantId: f.tenantId, patientId: f.other.id, email: `  ${f.account.email!.toUpperCase()}  `, status: 'active' } });
    const before = await db.patientPortalToken.count({ where: { tenantId: f.tenantId, type: 'magic_login' } });
    const response = await app.inject({ method: 'POST', url: '/v1/portal/auth/request-link', payload: { clinicSlug: `portal-${f.tenantId.slice(0, 8)}`, email: f.account.email } });
    expect(response.statusCode).toBe(200);
    expect(response.json().devToken).toBeUndefined();
    expect(await db.patientPortalToken.count({ where: { tenantId: f.tenantId, type: 'magic_login' } })).toBe(before);
  });

  it('requires explicit secondary/replacement intent, enforces range CAS, maps overlap to 409, and clears stale payer references', async () => {
    const f = await fixture();
    const first = await app.inject({ method: 'POST', url: '/v1/portal/insurance', headers: f.headers, payload: {
      planName: 'Primary Plan', memberId: 'PRIMARY-100', coverageOrder: 1,
      effectiveFrom: '2026-01-01T00:00:00.000Z',
    } });
    expect(first.statusCode).toBe(201);

    const implicitSecond = await app.inject({ method: 'POST', url: '/v1/portal/insurance', headers: f.headers, payload: {
      planName: 'Implicit Other', memberId: 'OTHER-100', coverageOrder: 2,
      effectiveFrom: '2026-01-01T00:00:00.000Z',
    } });
    expect(implicitSecond.statusCode).toBe(409);
    expect(implicitSecond.json().error).toBe('insurance_intent_required');

    const secondary = await app.inject({ method: 'POST', url: '/v1/portal/insurance', headers: f.headers, payload: {
      operation: 'add_secondary', planName: 'Secondary Plan', memberId: 'SECONDARY-100', coverageOrder: 2,
      effectiveFrom: '2026-01-01T00:00:00.000Z', effectiveTo: '2027-01-01T00:00:00.000Z',
    } });
    expect(secondary.statusCode).toBe(201);
    const secondaryRetry = await app.inject({ method: 'POST', url: '/v1/portal/insurance', headers: f.headers, payload: {
      operation: 'add_secondary', planName: 'Secondary Plan', memberId: 'SECONDARY-100', coverageOrder: 2,
      effectiveFrom: '2026-01-01T00:00:00.000Z', effectiveTo: '2027-01-01T00:00:00.000Z',
    } });
    expect(secondaryRetry.statusCode).toBe(200);
    expect(secondaryRetry.json()).toMatchObject({ id: secondary.json().id, deduped: true });

    const overlap = await app.inject({ method: 'POST', url: '/v1/portal/insurance', headers: f.headers, payload: {
      operation: 'add_secondary', planName: 'Overlap Plan', memberId: 'OVERLAP-100', coverageOrder: 2,
      effectiveFrom: '2026-06-01T00:00:00.000Z', effectiveTo: '2027-06-01T00:00:00.000Z',
    } });
    expect(overlap.statusCode).toBe(409);
    expect(overlap.json().error).toBe('coverage_conflict');

    const primaryId = first.json().id as string;
    await db.patientInsurancePolicy.update({ where: { id: primaryId }, data: { payerReference: 'stale-provider-member-reference' } });
    const before = await db.patientInsurancePolicy.findUniqueOrThrow({ where: { id: primaryId } });
    const replacementPayload = {
      operation: 'replace', replacePolicyId: primaryId, expectedUpdatedAt: before.updatedAt.toISOString(),
      planName: 'Replacement Primary', memberId: 'PRIMARY-200', coverageOrder: 1,
      effectiveFrom: '2026-01-01T00:00:00.000Z',
    } as const;
    const replaced = await app.inject({ method: 'POST', url: '/v1/portal/insurance', headers: f.headers, payload: replacementPayload });
    expect(replaced.statusCode).toBe(200);
    expect(await db.patientInsurancePolicy.findUniqueOrThrow({ where: { id: primaryId } })).toMatchObject({ memberId: 'PRIMARY-200', payerReference: null, verificationStatus: 'pending' });

    const stale = await app.inject({ method: 'POST', url: '/v1/portal/insurance', headers: f.headers, payload: replacementPayload });
    expect(stale.statusCode).toBe(200);
    expect(stale.json()).toMatchObject({ id: primaryId, deduped: true });

    const afterReplacement = await db.patientInsurancePolicy.findUniqueOrThrow({ where: { id: primaryId } });
    const preserveEffectiveFrom = await app.inject({ method: 'POST', url: '/v1/portal/insurance', headers: f.headers, payload: {
      operation: 'replace', replacePolicyId: primaryId, expectedUpdatedAt: afterReplacement.updatedAt.toISOString(),
      planName: 'Replacement Primary Plus', memberId: 'PRIMARY-201', coverageOrder: 1,
    } });
    expect(preserveEffectiveFrom.statusCode).toBe(200);
    expect((await db.patientInsurancePolicy.findUniqueOrThrow({ where: { id: primaryId } })).effectiveFrom.toISOString()).toBe('2026-01-01T00:00:00.000Z');

    const current = await db.patientInsurancePolicy.findUniqueOrThrow({ where: { id: primaryId } });
    const conflictingPatch = await app.inject({ method: 'PATCH', url: `/v1/portal/insurance/${primaryId}`, headers: f.headers, payload: {
      expectedUpdatedAt: current.updatedAt.toISOString(), coverageOrder: 2,
      effectiveFrom: '2026-06-01T00:00:00.000Z', effectiveTo: '2026-12-01T00:00:00.000Z',
    } });
    expect(conflictingPatch.statusCode).toBe(409);
    expect(conflictingPatch.json().error).toBe('coverage_conflict');
  });

  it('queues review instead of sending signup credentials to a stale portal-account contact', async () => {
    const f = await fixture();
    const newEmail = `new-${f.tenantId.slice(0, 8)}@portal.test`;
    await db.patient.update({ where: { id: f.patient.id }, data: { email: newEmail } });
    const response = await app.inject({ method: 'POST', url: '/v1/portal/auth/signup', payload: { clinicSlug: `portal-${f.tenantId.slice(0, 8)}`, email: newEmail } });
    expect(response.statusCode).toBe(200);
    expect(response.json().devToken).toBeUndefined();
    expect((await db.patientPortalAccount.findUniqueOrThrow({ where: { id: f.account.id } })).email).toBe(f.account.email);
    expect(await db.patientPortalToken.count({ where: { tenantId: f.tenantId, type: 'magic_login' } })).toBe(0);
    expect(await db.portalAccessRequest.count({ where: { tenantId: f.tenantId, email: newEmail, status: 'pending' } })).toBe(1);
  });

  it('returns only self-owned document metadata, never storage keys or fabricated result/download access', async () => {
    const f = await fixture();
    const ownPacket = await db.patientIntakePacket.create({ data: { tenantId: f.tenantId, patientId: f.patient.id, status: 'draft' } });
    const otherPacket = await db.patientIntakePacket.create({ data: { tenantId: f.tenantId, patientId: f.other.id, status: 'draft' } });
    const own = await db.patientIntakeDocument.create({ data: { tenantId: f.tenantId, packetId: ownPacket.id, documentType: 'insurance_card', fileName: 'insurance.pdf', storageProvider: 'synthetic', storageKey: 'secret/own-object', status: 'metadata_only' } });
    await db.patientIntakeDocument.create({ data: { tenantId: f.tenantId, packetId: otherPacket.id, documentType: 'photo_id', fileName: 'other.pdf', storageProvider: 'synthetic', storageKey: 'secret/other-object', status: 'metadata_only' } });

    const documents = await app.inject({ method: 'GET', url: '/v1/portal/documents', headers: f.headers });
    expect(documents.statusCode).toBe(200);
    expect(documents.json()).toMatchObject({ capability: { uploadAvailable: false, downloadAvailable: false }, items: [{ id: own.id, downloadUrl: null }] });
    expect(documents.json().items).toHaveLength(1);
    expect(documents.body).not.toContain('secret/');
    expect(documents.body).not.toContain(otherPacket.id);

    const results = await app.inject({ method: 'GET', url: '/v1/portal/results', headers: f.headers });
    expect(results.statusCode).toBe(200);
    expect(results.json()).toEqual({ capability: { available: false, reason: 'patient_result_release_workflow_not_configured' }, items: [] });
  });

  it('returns only notification events explicitly addressed to the session patient', async () => {
    const f = await fixture();
    const own = await db.notificationEvent.create({ data: { tenantId: f.tenantId, patientId: f.patient.id, recipientType: 'patient', channel: 'email', status: 'delivered' } });
    const other = await db.notificationEvent.create({ data: { tenantId: f.tenantId, patientId: f.other.id, recipientType: 'patient', channel: 'sms', status: 'failed' } });
    await db.notificationEvent.create({ data: { tenantId: f.tenantId, patientId: f.patient.id, recipientType: 'doctor', channel: 'in_app', status: 'queued' } });

    const response = await app.inject({ method: 'GET', url: '/v1/portal/notifications', headers: f.headers });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual([expect.objectContaining({ id: own.id, channel: 'email', status: 'delivered', title: 'Clinic notification' })]);
    expect(response.body).not.toContain(other.id);
  });

  it('serializes estimate acknowledgment so concurrent retries create one audit', async () => {
    const f = await fixture();
    const estimate = await db.patientResponsibilityEstimate.create({ data: { tenantId: f.tenantId, branchId: f.branchId, patientId: f.patient.id, reason: 'Synthetic estimate' } });
    const responses = await Promise.all(Array.from({ length: 5 }, () => app.inject({ method: 'POST', url: `/v1/portal/estimates/${estimate.id}/acknowledge`, headers: f.headers })));
    expect(responses.every(response => response.statusCode === 200)).toBe(true);
    expect(responses.filter(response => response.json().deduped === false)).toHaveLength(1);
    expect(await db.auditEvent.count({ where: { tenantId: f.tenantId, action: 'portal.estimate.acknowledged', resourceId: estimate.id } })).toBe(1);
  });

  it('uses expected-state preference updates and deduplicates exact retries', async () => {
    const f = await fixture();
    const first = await app.inject({ method: 'PATCH', url: '/v1/portal/preferences', headers: f.headers, payload: { email: true, expected: { email: false } } });
    expect(first.statusCode).toBe(200);
    expect(first.json().deduped).toBe(false);
    const stale = await app.inject({ method: 'PATCH', url: '/v1/portal/preferences', headers: f.headers, payload: { email: false, expected: { email: false } } });
    expect(stale.statusCode).toBe(409);
    expect(stale.json().error).toBe('preference_conflict');
    const retry = await app.inject({ method: 'PATCH', url: '/v1/portal/preferences', headers: f.headers, payload: { email: true, expected: { email: true } } });
    expect(retry.statusCode).toBe(200);
    expect(retry.json().deduped).toBe(true);
    expect(await db.consentEvent.count({ where: { tenantId: f.tenantId, patientId: f.patient.id, purpose: 'EMAIL' } })).toBe(1);
  });

  it('revokes other sessions and unused login credentials after a contact identity change', async () => {
    const f = await fixture();
    const secondToken = await issuePortalSession(app, f.account, db);
    const magic = createMagicToken();
    await db.patientPortalToken.create({ data: { tenantId: f.tenantId, accountId: f.account.id, tokenHash: magic.hash, type: 'magic_login', expiresAt: new Date(Date.now() + 60_000) } });
    const current = await db.patient.findUniqueOrThrow({ where: { id: f.patient.id } });

    const update = await app.inject({ method: 'PATCH', url: '/v1/portal/profile', headers: f.headers, payload: { email: `changed-${f.tenantId.slice(0, 8)}@portal.test`, expectedUpdatedAt: current.updatedAt.toISOString() } });
    expect(update.statusCode).toBe(200);
    expect((await app.inject({ method: 'GET', url: '/v1/portal/auth/me', headers: f.headers })).statusCode).toBe(200);
    expect((await app.inject({ method: 'GET', url: '/v1/portal/auth/me', headers: { authorization: `Bearer ${secondToken}` } })).statusCode).toBe(401);
    expect(await db.patientPortalToken.count({ where: { accountId: f.account.id, type: 'magic_login', usedAt: null } })).toBe(0);
  });

  it('rejects every portal feature after the patient becomes archived', async () => {
    const f = await fixture();
    await db.patient.update({ where: { id: f.patient.id }, data: { deletedAt: new Date(), lifecycleStage: 'INACTIVE' } });
    for (const url of ['/v1/portal/dashboard', '/v1/portal/documents', '/v1/portal/notifications']) {
      const response = await app.inject({ method: 'GET', url, headers: f.headers });
      expect(response.statusCode, url).toBe(401);
    }
  });
});
