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
const { purgeDueReceptionistArtifacts } = await import('../lib/receptionist/privacyLifecycle');
const { runInTenantContext } = await import('../lib/tenantContext');

let app: FastifyInstance;

type Role = 'ADMIN' | 'COMPLIANCE_OFFICER' | 'FRONT_DESK';
const DAY = 86_400_000;
const daysAgo = (days: number) => new Date(Date.now() - days * DAY);
const daysAhead = (days: number) => new Date(Date.now() + days * DAY);

async function makeTenant() {
  const id = randomUUID();
  await db.tenant.create({ data: { id, name: `life-${id.slice(0, 6)}`, slug: `life-${id.slice(0, 8)}` } });
  const branch = await db.branch.create({ data: { tenantId: id, name: 'a', location: 'x' } });
  const otherBranch = await db.branch.create({ data: { tenantId: id, name: 'b', location: 'y' } });
  const patient = await db.patient.create({ data: { tenantId: id, branchId: branch.id, firstName: 'Jane', lastName: 'Roe', lifecycleStage: 'ACTIVE' } });
  const users = {} as Record<Role, string>;
  for (const role of ['ADMIN', 'COMPLIANCE_OFFICER', 'FRONT_DESK'] as Role[]) {
    const user = await db.user.create({ data: { tenantId: id, role, active: true, email: `${role}-${id.slice(0, 8)}@life.test`, displayName: role } });
    users[role] = user.id;
  }
  return { id, branchId: branch.id, otherBranchId: otherBranch.id, patientId: patient.id, users };
}

type Tenant = Awaited<ReturnType<typeof makeTenant>>;

function call(tenantId: string, data: Record<string, unknown> = {}) {
  return db.receptionistCallLog.create({
    data: { tenantId, recordingUrl: 'https://artifact.test/audio', transcriptSummary: 'sensitive summary', ...data },
  });
}

const expired = () => ({ recordingRetentionExpiresAt: daysAgo(1), transcriptRetentionExpiresAt: daysAgo(1) });
const reload = (id: string) => db.receptionistCallLog.findUniqueOrThrow({ where: { id } });

function purge(tenantId: string, options: Record<string, unknown> = {}) {
  return runInTenantContext(
    { tenantId, actorId: 'worker:test-purge', actorRole: 'WORKER', source: 'worker' },
    async () => await purgeDueReceptionistArtifacts(options),
  );
}

const as = (t: Tenant, role: Role) => ({
  authorization: `Bearer ${app.jwt.sign({ userId: t.users[role], tenantId: t.id, role, type: 'access' })}`,
});

beforeAll(async () => { app = await buildApp(); }, 60_000);
afterAll(async () => { await app?.close(); await db.$disconnect(); });

describe('retention purge', () => {
  it('dry run reports what it would purge and changes nothing', async () => {
    const t = await makeTenant();
    const row = await call(t.id, expired());

    const result = await purge(t.id, { dryRun: true });

    expect(result).toMatchObject({ dryRun: true, wouldPurge: 2, localPurges: 0, vendorConfirmed: 0 });
    expect(await reload(row.id)).toMatchObject({ recordingUrl: 'https://artifact.test/audio', transcriptSummary: 'sensitive summary' });
    expect(await db.receptionistArtifactLifecycleEvent.count({ where: { callLogId: row.id } })).toBe(0);
  }, 60_000);

  it('caps artifact age at the tenant dataRetentionDays, even with a later or missing expiry', async () => {
    const t = await makeTenant();
    await db.tenantSecurityPolicy.create({ data: { tenantId: t.id, dataRetentionDays: 30 } });
    const laterExpiry = await call(t.id, { createdAt: daysAgo(40), recordingRetentionExpiresAt: daysAhead(100), transcriptRetentionExpiresAt: daysAhead(100) });
    const noExpiry = await call(t.id, { createdAt: daysAgo(40) });
    const young = await call(t.id, { createdAt: daysAgo(10) });

    // Off by default: the cap deletes irreversibly, so only own expiry counts.
    await purge(t.id);
    expect(await reload(laterExpiry.id)).toMatchObject({ transcriptSummary: 'sensitive summary' });
    expect(await reload(noExpiry.id)).toMatchObject({ transcriptSummary: 'sensitive summary' });

    await purge(t.id, { applyDataRetentionCap: true });

    expect(await reload(laterExpiry.id)).toMatchObject({ recordingUrl: null, transcriptSummary: null });
    expect(await reload(noExpiry.id)).toMatchObject({ recordingUrl: null, transcriptSummary: null });
    expect(await reload(young.id)).toMatchObject({ transcriptSummary: 'sensitive summary' });
  }, 60_000);

  it('does not let held calls crowd unheld calls out of the batch', async () => {
    const t = await makeTenant();
    const held = await call(t.id, expired());
    await db.receptionistCallLegalHold.create({ data: { tenantId: t.id, callLogId: held.id, reason: 'Litigation', authority: 'counsel' } });
    const free = await call(t.id, expired());

    await purge(t.id, { limit: 1, maxBatches: 1 });

    expect(await reload(free.id)).toMatchObject({ recordingUrl: null, transcriptSummary: null });
    expect(await reload(held.id)).toMatchObject({ transcriptSummary: 'sensitive summary' });
  }, 60_000);

  it('works through everything due in one run, not just the first batch', async () => {
    const t = await makeTenant();
    const rows = [await call(t.id, expired()), await call(t.id, expired()), await call(t.id, expired())];

    const result = await purge(t.id, { limit: 1 });

    expect(result).toMatchObject({ scanned: 3, localPurges: 6, moreDue: false });
    for (const row of rows) expect(await reload(row.id)).toMatchObject({ recordingUrl: null, transcriptSummary: null });
  }, 60_000);

  it('stops at the per-run batch ceiling and says more is due', async () => {
    const t = await makeTenant();
    await call(t.id, expired());
    await call(t.id, expired());

    const result = await purge(t.id, { limit: 1, maxBatches: 1 });

    expect(result).toMatchObject({ scanned: 1, localPurges: 2, moreDue: true });
    expect(await db.receptionistCallLog.count({ where: { tenantId: t.id, recordingUrl: { not: null } } })).toBe(1);
  }, 60_000);
});

describe('legal hold routes', () => {
  const url = '/v1/compliance/legal-holds';
  const body = (callLogId: string, extra: Record<string, unknown> = {}) => ({ callLogId, reason: 'Litigation preservation', authority: 'counsel', ...extra });

  it('places a hold the purge respects, lists it, and releases it', async () => {
    const t = await makeTenant();
    const row = await call(t.id, expired());
    const headers = as(t, 'COMPLIANCE_OFFICER');

    const placed = await app.inject({ method: 'POST', url, headers, payload: body(row.id) });
    expect(placed.statusCode).toBe(201);
    expect(placed.json()).toMatchObject({ callLogId: row.id, scope: null, status: 'ACTIVE', placedByUserId: t.users.COMPLIANCE_OFFICER });

    await purge(t.id);
    expect(await reload(row.id)).toMatchObject({ transcriptSummary: 'sensitive summary' });

    const duplicate = await app.inject({ method: 'POST', url, headers, payload: body(row.id) });
    expect(duplicate.statusCode).toBe(409);

    const listed = await app.inject({ method: 'GET', url: `${url}?status=ACTIVE`, headers });
    expect(listed.json().map((hold: { id: string }) => hold.id)).toEqual([placed.json().id]);

    const released = await app.inject({ method: 'POST', url: `${url}/${placed.json().id}/release`, headers, payload: { reason: 'Matter closed' } });
    expect(released.statusCode).toBe(200);
    expect(released.json()).toMatchObject({ status: 'RELEASED', releasedByUserId: t.users.COMPLIANCE_OFFICER, releaseReason: 'Matter closed' });

    await purge(t.id);
    expect(await reload(row.id)).toMatchObject({ recordingUrl: null, transcriptSummary: null });
    expect(await db.auditEvent.count({ where: { tenantId: t.id, action: { in: ['compliance.legalHold.placed', 'compliance.legalHold.released'] } } })).toBe(2);
  }, 60_000);

  it('warns when vendor deletion has already started, because the hold cannot undo it', async () => {
    const t = await makeTenant();
    const [gone, kept] = [await call(t.id), await call(t.id)];
    await db.receptionistArtifactLifecycleEvent.create({ data: { tenantId: t.id, callLogId: gone.id, artifactType: 'RECORDING', action: 'VENDOR_DELETE_REQUESTED', provider: 'retell' } });
    const headers = as(t, 'ADMIN');

    const late = await app.inject({ method: 'POST', url, headers, payload: body(gone.id) });
    const inTime = await app.inject({ method: 'POST', url, headers, payload: body(kept.id) });

    expect(late.json()).toMatchObject({ vendorDeletionStarted: true });
    expect(inTime.json()).toMatchObject({ vendorDeletionStarted: false });
  }, 60_000);

  it('is limited to compliance:manage, the caller\'s tenant, and the caller\'s branch', async () => {
    const [a, b] = [await makeTenant(), await makeTenant()];
    const otherBranchPatient = await db.patient.create({ data: { tenantId: a.id, branchId: a.otherBranchId, firstName: 'O', lastName: 'B', lifecycleStage: 'ACTIVE' } });
    const mine = await call(a.id);
    const otherBranch = await call(a.id, { patientId: otherBranchPatient.id });
    const foreign = await call(b.id);

    expect((await app.inject({ method: 'POST', url, headers: as(a, 'FRONT_DESK'), payload: body(mine.id) })).statusCode).toBe(403);
    expect((await app.inject({ method: 'POST', url, headers: as(a, 'ADMIN'), payload: body(foreign.id) })).statusCode).toBe(404);
    expect((await app.inject({ method: 'POST', url, headers: { ...as(a, 'ADMIN'), 'x-carecommand-clinic-id': a.branchId }, payload: body(otherBranch.id) })).statusCode).toBe(404);
    expect(await db.receptionistCallLegalHold.count({ where: { tenantId: { in: [a.id, b.id] } } })).toBe(0);
  }, 60_000);
});

describe('patient data export completeness', () => {
  it('includes the patient\'s calls, messages, portal and device data, and no one else\'s', async () => {
    const t = await makeTenant();
    const own = { tenantId: t.id, patientId: t.patientId };
    const other = await db.patient.create({ data: { tenantId: t.id, branchId: t.branchId, firstName: 'Other', lastName: 'Person', lifecycleStage: 'ACTIVE' } });

    await call(t.id, { patientId: t.patientId, transcriptSummary: 'own call' });
    await call(t.id, { patientId: other.id, transcriptSummary: 'SOMEONE-ELSE' });
    await db.conversation.create({ data: { ...own, channel: 'SMS', status: 'open', latestMessage: 'own message' } });
    await db.conversation.create({ data: { tenantId: t.id, patientId: other.id, channel: 'SMS', status: 'open', latestMessage: 'SOMEONE-ELSE' } });
    await db.campaignSuppression.create({ data: { ...own, channel: 'SMS', reason: 'opt_out' } });
    await db.notificationEvent.create({ data: { ...own, recipientType: 'patient', channel: 'sms' } });
    const account = await db.patientPortalAccount.create({ data: { ...own, email: 'jane@life.test' } });
    await db.patientPortalToken.create({ data: { tenantId: t.id, accountId: account.id, tokenHash: `SECRET-HASH-${randomUUID()}`, type: 'invite', expiresAt: daysAhead(1) } });
    await db.patientDeviceEnrollment.create({ data: { ...own, providerKey: 'manual' } });
    await db.deviceReading.create({ data: { ...own, readingType: 'glucose', value: '101', capturedAt: new Date() } });
    await db.readingAlert.create({ data: { ...own, severity: 'high', alertType: 'abnormal_reading' } });
    await db.patientConsent.create({ data: own });
    await call(t.id, { patientId: t.patientId, transcriptSummary: null, operationalNotes: { followUpNotes: 'STAFF-ONLY note' } });
    await db.notificationEvent.create({ data: { ...own, recipientType: 'nurse', recipientLabel: 'STAFF-ONLY name', channel: 'in_app' } });
    const payToken = randomUUID();
    await db.paymentRequest.create({ data: { ...own, branchId: t.branchId, status: 'pending', reason: 'copay', mode: 'link', publicToken: payToken, paymentUrl: 'https://pay.test/SECRET-URL' } });
    await db.patientIntakePacket.create({ data: { ...own, publicTokenHash: `SECRET-INTAKE-${randomUUID()}` } });

    const res = await app.inject({ method: 'GET', url: `/v1/patients/${t.patientId}/data-export`, headers: as(t, 'ADMIN') });

    expect(res.statusCode).toBe(200);
    const { records, counts } = res.json();
    expect(records.calls.map((c: { transcriptSummary: string }) => c.transcriptSummary)).toEqual(expect.arrayContaining(['own call', null]));
    expect(records.messages.conversations.map((c: { latestMessage: string }) => c.latestMessage)).toEqual(['own message']);
    expect(records.messages.notifications).toHaveLength(2);
    expect(records.messages.suppressions).toHaveLength(1);
    expect(records.portal.account.email).toBe('jane@life.test');
    expect(records.portal.tokens).toHaveLength(1);
    expect(records.devices.enrollments).toHaveLength(1);
    expect(records.devices.readings).toHaveLength(1);
    expect(records.devices.alerts).toHaveLength(1);
    expect(records.devices.consents).toHaveLength(1);
    expect(counts).toMatchObject({ calls: 2, conversations: 1, deviceReadings: 1 });
    expect(res.body).not.toContain('SOMEONE-ELSE');
    expect(res.body).not.toContain('SECRET-');
    expect(res.body).not.toContain(payToken);
    expect(res.body).not.toContain('STAFF-ONLY');
  }, 60_000);
});
