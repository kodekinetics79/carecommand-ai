import 'dotenv/config';

import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { createHmac, randomUUID } from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { FastifyInstance } from 'fastify';

// Inbound STOP, campaign quiet hours, email adapter agreement and the WhatsApp
// shut-off. Every test builds its own tenant; the Twilio endpoint is a local
// stub so "nothing was sent" is counted, not assumed.
const { fixtureDb: db } = await import('./helpers/fixtureDb');
const { env } = await import('../config/env');
const { buildApp } = await import('../app');
const { dispatchCampaign } = await import('../lib/campaignDispatch');
const { runScheduledCampaigns } = await import('../modules/campaigns/jobs');
const { sendMessage } = await import('../lib/commsProvider');
const { channelStatus, isSuppressed } = await import('../lib/campaigns');
const { buildCampaignLaunchPreview } = await import('../lib/campaignIntegrity');
const { __setProviderSnapshotForTests } = await import('../lib/providerCredentials');
const { recomputeEntitlements } = await import('../lib/entitlements');
const { runWithJobTenantContext } = await import('../lib/tenantContext');
const { zoneWhereHourIs } = await import('./helpers/daytimeZone');

const TOKEN = 'window4-inbound-token';
const INBOUND = '/v1/crm/webhooks/sms/inbound';

let app: FastifyInstance;
let stub: http.Server;
let stubHits = 0;
const tenantIds: string[] = [];
const original = {
  NODE_ENV: env.NODE_ENV, TWILIO_ACCOUNT_SID: env.TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN: env.TWILIO_AUTH_TOKEN,
  TWILIO_FROM_NUMBER: env.TWILIO_FROM_NUMBER, TWILIO_BASE_URL: env.TWILIO_BASE_URL,
};

const NIGHT = () => zoneWhereHourIs(2);
const NOON = () => zoneWhereHourIs(12);

const randomPhone = () => `+1555${String(Math.floor(Math.random() * 9_000_000) + 1_000_000)}`;

const asWorker = <T>(tenantId: string, fn: () => Promise<T>) => runWithJobTenantContext(tenantId, fn, 'worker:test-w4');
const dispatch = (tenantId: string, campaignId: string) => asWorker(tenantId, () => dispatchCampaign(tenantId, campaignId));

// The mock account never calls the stub, so campaign sends are counted from the delivery rows.
const accepted = (campaignId: string) => db.campaignDelivery.count({ where: { campaignId, status: 'accepted' } });

async function makeTenant(timezone = NOON()) {
  const id = randomUUID();
  tenantIds.push(id);
  await db.tenant.create({ data: { id, name: `w4-${id.slice(0, 6)}`, slug: `w4-${id.slice(0, 8)}` } });
  const plan = await db.subscriptionPlan.findUniqueOrThrow({ where: { key: 'enterprise' } });
  await db.tenantSubscription.create({ data: { tenantId: id, planId: plan.id, status: 'ACTIVE', startedAt: new Date() } });
  await recomputeEntitlements(id, db);
  const branch = await db.branch.create({ data: { tenantId: id, name: 'Main', location: 'Main St', timezone, active: true } });
  const admin = await db.user.create({ data: { tenantId: id, role: 'ADMIN', active: true, email: `a-${id.slice(0, 8)}@w4.test`, displayName: 'Admin' } });
  return { id, branchId: branch.id, adminId: admin.id };
}

async function makePatient(tenantId: string, branchId: string, phone: string) {
  return db.patient.create({
    data: { tenantId, branchId, firstName: 'Inactive', lastName: 'Patient', phone, lifecycleStage: 'ACTIVE', lastVisitAt: new Date('2020-01-01T00:00:00Z') },
  });
}

async function makeAuthorizedCampaign(tenantId: string, userId: string, extra: Record<string, unknown> = {}) {
  const campaign = await db.campaign.create({
    data: {
      tenantId, name: 'Reactivation', goal: 'inactive_patient_reactivation', status: 'SCHEDULED', channels: [],
      campaignType: 'inactive_patient_reactivation', audienceType: 'inactive_patients', campaignChannel: 'sms',
      messageTemplate: 'Hi {{firstName}}', requiresApproval: true, approvedAt: new Date(), approvedByUserId: userId,
      ...extra,
    },
  });
  const preview = await asWorker(tenantId, () => buildCampaignLaunchPreview(tenantId, campaign));
  await db.campaign.update({
    where: { id: campaign.id },
    data: { dispatchAuthorizationFingerprint: preview.fingerprint, dispatchAuthorizedByUserId: userId, dispatchAuthorizedAt: new Date() },
  });
  return campaign.id;
}

function twilioSignature(params: Record<string, string>, url = `${env.PUBLIC_API_URL}${INBOUND}`, token = TOKEN) {
  const data = Object.keys(params).sort().reduce((acc, key) => acc + key + params[key], url);
  return createHmac('sha1', token).update(Buffer.from(data, 'utf-8')).digest('base64');
}

function inbound(params: Record<string, string>, signature: string | null = twilioSignature(params)) {
  return app.inject({
    method: 'POST', url: INBOUND,
    headers: { 'content-type': 'application/x-www-form-urlencoded', ...(signature ? { 'x-twilio-signature': signature } : {}) },
    payload: new URLSearchParams(params).toString(),
  });
}

const stopMessage = (from: string, body = 'STOP') => ({ From: from, To: '+15550000000', Body: body, MessageSid: `SM${randomUUID().replace(/-/g, '')}` });

beforeAll(async () => {
  stub = http.createServer((req, res) => {
    stubHits += 1;
    req.resume();
    req.on('end', () => { res.writeHead(201, { 'content-type': 'application/json' }); res.end(JSON.stringify({ sid: `SM${stubHits}` })); });
  });
  await new Promise<void>(resolve => stub.listen(0, '127.0.0.1', resolve));
  app = await buildApp();
});

beforeEach(() => {
  stubHits = 0;
  __setProviderSnapshotForTests({});
  Object.assign(env, {
    NODE_ENV: 'test', TWILIO_ACCOUNT_SID: 'mock_w4_sid', TWILIO_AUTH_TOKEN: TOKEN, TWILIO_FROM_NUMBER: '+15550000000',
    TWILIO_BASE_URL: `http://127.0.0.1:${(stub.address() as AddressInfo).port}`,
  });
});

afterAll(async () => {
  Object.assign(env, original);
  await app.close();
  await new Promise(resolve => stub.close(resolve));
  for (const id of tenantIds) await db.tenant.delete({ where: { id } }).catch(() => {});
});

describe('inbound SMS STOP', () => {
  it('records an opt-out in every clinic that holds the number, and nowhere else', async () => {
    const [a, b, other] = [await makeTenant(), await makeTenant(), await makeTenant()];
    const phone = randomPhone();
    await makePatient(a.id, a.branchId, phone);
    // Stored without the country code, as staff type it.
    await db.lead.create({ data: { tenantId: b.id, name: 'Lead', phone: `(555) ${phone.slice(5, 8)}-${phone.slice(8)}`, service: 'x', source: 'x', channel: 'SMS', stage: 'new-inquiry' } });

    const response = await inbound(stopMessage(phone, ' Stop. '));

    expect(response.statusCode).toBe(200);
    expect(response.body).toContain('<Response');
    expect(await asWorker(a.id, () => isSuppressed(a.id, { destination: phone }, 'sms'))).toBe(true);
    expect(await asWorker(b.id, () => isSuppressed(b.id, { destination: phone }, 'sms'))).toBe(true);
    expect(await db.receptionistOptOut.count({ where: { tenantId: other.id } })).toBe(0);
  });

  it('is idempotent across a provider retry', async () => {
    const t = await makeTenant();
    const phone = randomPhone();
    await makePatient(t.id, t.branchId, phone);
    const message = stopMessage(phone);
    await inbound(message);
    await inbound(message);
    expect(await db.receptionistOptOut.count({ where: { tenantId: t.id } })).toBe(1);
  });

  it('ignores ordinary replies', async () => {
    const t = await makeTenant();
    const phone = randomPhone();
    await makePatient(t.id, t.branchId, phone);
    const response = await inbound(stopMessage(phone, 'please stop by at 3'));
    expect(response.statusCode).toBe(200);
    expect(await db.receptionistOptOut.count({ where: { tenantId: t.id } })).toBe(0);
  });

  it('rejects a missing or forged signature without writing', async () => {
    const t = await makeTenant();
    const phone = randomPhone();
    await makePatient(t.id, t.branchId, phone);
    const message = stopMessage(phone);
    expect((await inbound(message, null)).statusCode).toBe(403);
    expect((await inbound(message, twilioSignature(message, undefined, 'wrong-token'))).statusCode).toBe(403);
    expect(await db.receptionistOptOut.count({ where: { tenantId: t.id } })).toBe(0);
  });
});

describe('campaign quiet hours', () => {
  it('are on by default in the recipient branch timezone, then send once the window opens', async () => {
    const t = await makeTenant(NIGHT());
    await makePatient(t.id, t.branchId, randomPhone());
    const campaignId = await makeAuthorizedCampaign(t.id, t.adminId);

    const summary = await dispatch(t.id, campaignId);
    expect(await accepted(campaignId)).toBe(0);
    expect(summary.quietHours).toBe(1);
    expect((await db.campaign.findUniqueOrThrow({ where: { id: campaignId } })).status).toBe('SCHEDULED');

    // Still night: the scheduler must leave it alone.
    await runScheduledCampaigns(new Date(), t.id);
    expect(await accepted(campaignId)).toBe(0);

    // The window opens. A launch with no scheduledAt is still picked up.
    await db.branch.update({ where: { id: t.branchId }, data: { timezone: NOON() } });
    await runScheduledCampaigns(new Date(), t.id);
    expect(await accepted(campaignId)).toBe(1);
    await runScheduledCampaigns(new Date(), t.id);
    expect(await accepted(campaignId)).toBe(1);
  });

  it('holds only the recipients whose own branch is in quiet hours', async () => {
    const t = await makeTenant(NOON());
    const nightBranch = await db.branch.create({ data: { tenantId: t.id, name: 'Far', location: 'Far St', timezone: NIGHT(), active: true } });
    await makePatient(t.id, t.branchId, randomPhone());
    await makePatient(t.id, nightBranch.id, randomPhone());
    const campaignId = await makeAuthorizedCampaign(t.id, t.adminId);

    const summary = await dispatch(t.id, campaignId);

    expect(summary.accepted).toBe(1);
    expect(summary.quietHours).toBe(1);
    expect(await accepted(campaignId)).toBe(1);
    expect((await db.campaign.findUniqueOrThrow({ where: { id: campaignId } })).status).toBe('SCHEDULED');
  });

  it('can be replaced per campaign with a different window', async () => {
    const t = await makeTenant(NIGHT());
    await makePatient(t.id, t.branchId, randomPhone());
    const campaignId = await makeAuthorizedCampaign(t.id, t.adminId, { quietHours: { start: '12:00', end: '13:00' } });
    expect((await dispatch(t.id, campaignId)).accepted).toBe(1);
  });
});

describe('email adapter', () => {
  it('sends over SMTP when readiness reports SMTP', async () => {
    const t = await makeTenant();
    // A saved credential with SMTP fields and no explicit adapter name.
    __setProviderSnapshotForTests({ email: { smtpHost: '127.0.0.1', smtpPort: '587', username: 'u', password: 'p', fromAddress: 'clinic@example.test' } });
    expect(channelStatus('email')).toMatchObject({ configured: true, provider: 'smtp' });

    const result = await asWorker(t.id, () => sendMessage('email', 'patient@example.test', 's', 'b', randomUUID(), { tenantId: t.id }));

    expect(result.failureReason).toBe('smtp_connection_failed');
  });
});

describe('WhatsApp', () => {
  it('is never handed to Twilio as a plain number', async () => {
    const t = await makeTenant();
    Object.assign(env, { TWILIO_ACCOUNT_SID: 'AC_w4_stub' });
    const result = await asWorker(t.id, () => sendMessage('whatsapp', randomPhone(), 's', 'b', randomUUID(), { tenantId: t.id }));
    expect(stubHits).toBe(0);
    expect(result).toMatchObject({ ok: false, failureReason: 'whatsapp_not_available' });
  });

  it('cannot be chosen for a campaign or a lead send', async () => {
    const t = await makeTenant();
    const headers = { authorization: `Bearer ${app.jwt.sign({ userId: t.adminId, tenantId: t.id, role: 'ADMIN', type: 'access' })}` };
    const create = await app.inject({ method: 'POST', url: '/v1/crm/campaigns', headers, payload: { name: 'WA', campaignType: 'custom', channel: 'whatsapp' } });
    expect(create.statusCode).toBe(400);
    const lead = await db.lead.create({ data: { tenantId: t.id, name: 'Lead', phone: randomPhone(), service: 'x', source: 'x', channel: 'WHATSAPP', stage: 'new-inquiry' } });
    const send = await app.inject({ method: 'POST', url: `/v1/crm/leads/${lead.id}/send`, headers, payload: { cta: 'send_follow_up', channel: 'whatsapp' } });
    expect(send.statusCode).toBe(400);
    expect(stubHits).toBe(0);
  });
});
