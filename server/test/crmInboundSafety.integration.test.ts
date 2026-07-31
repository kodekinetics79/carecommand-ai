import 'dotenv/config';
import { createHmac, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';

process.env.CAMPAIGN_WEBHOOK_SECRET = 'synthetic-crm-webhook-secret';

const { buildApp } = await import('../app');
const { fixtureDb } = await import('./helpers/fixtureDb');
const { db } = await import('../lib/db');
const { env } = await import('../config/env');
const { campaignProviderIngressLookupKey, campaignDestinationHash } = await import('../lib/campaigns');
const { runWithJobTenantContext } = await import('../lib/tenantContext');
const { sendMessage: sendMessageUnscoped } = await import('../lib/commsProvider');
const { normalizeInboundKeyword } = await import('../modules/campaigns/inbound');

let app: FastifyInstance;
let tenantId: string;
let otherTenantId: string;
let mappingId: string;
let branchId: string;
let adminId: string;
const provider = 'internal_hmac_gateway';
const inboundWebhookUrl = '/v1/crm/webhooks/inbound-gateway';
const twilioAccountSid = 'AC11111111111111111111111111111111';
const twilioAuthToken = 'synthetic_twilio_auth_token';
const providerAccountId = 'AC_synthetic_inbound';
const inboundDestination = '+15550001111';
const sharedSender = '+15552223333';

function signedHeaders(raw: string, timestamp = Math.floor(Date.now() / 1000)) {
  const ts = String(timestamp);
  return {
    'content-type': 'application/json',
    'x-provider-timestamp': ts,
    'x-provider-signature': createHmac('sha256', env.CAMPAIGN_WEBHOOK_SECRET!).update(`${ts}.`).update(raw).digest('hex'),
    'x-forwarded-for': '203.0.113.88',
  };
}

function inboundBody(overrides: Partial<Record<'provider' | 'providerAccountId' | 'eventId' | 'to' | 'from' | 'body', string>> = {}) {
  return JSON.stringify({ provider, providerAccountId, eventId: `evt-${randomUUID()}`, to: inboundDestination, from: sharedSender, body: 'STOP', ...overrides });
}

function twilioHeaders(params: Record<string, string>, path = '/v1/crm/webhooks/inbound/twilio') {
  const url = new URL(path, env.PUBLIC_API_URL).toString();
  const signed = Object.keys(params).sort().reduce((value, key) => `${value}${key}${params[key]}`, url);
  return {
    'content-type': 'application/x-www-form-urlencoded',
    'x-twilio-signature': createHmac('sha1', twilioAuthToken).update(signed).digest('base64'),
  };
}

beforeAll(async () => {
  app = await buildApp();
  tenantId = randomUUID();
  otherTenantId = randomUUID();
  await fixtureDb.tenant.create({ data: { id: tenantId, name: 'CRM inbound A', slug: `crm-in-a-${tenantId.slice(0, 8)}` } });
  await fixtureDb.tenant.create({ data: { id: otherTenantId, name: 'CRM inbound B', slug: `crm-in-b-${otherTenantId.slice(0, 8)}` } });
  const branch = await fixtureDb.branch.create({ data: { tenantId, name: 'Main', location: 'Synthetic' } });
  branchId = branch.id;
  adminId = (await fixtureDb.user.create({ data: {
    tenantId, email: `crm-inbound-${tenantId}@test.invalid`, displayName: 'CRM Inbound Admin', role: 'ADMIN',
  } })).id;
  await fixtureDb.patient.create({ data: { tenantId, branchId, firstName: 'Shared', lastName: 'Patient', phone: sharedSender, lifecycleStage: 'NEW' } });
  await fixtureDb.lead.createMany({ data: [
    { tenantId, name: 'Shared Lead One', phone: sharedSender, channel: 'SMS', service: 'General', stage: 'NEW', source: 'synthetic' },
    { tenantId, name: 'Shared Lead Two', phone: '+1 (555) 222-3333', channel: 'SMS', service: 'General', stage: 'NEW', source: 'synthetic' },
  ] });
  const mapping = await fixtureDb.campaignProviderIngressMapping.create({ data: {
    tenantId, provider, providerAccountId, inboundDestinationCanonical: inboundDestination,
    lookupKey: campaignProviderIngressLookupKey(provider, providerAccountId, inboundDestination),
  } });
  mappingId = mapping.id;
  await fixtureDb.campaignProviderIngressMapping.create({ data: {
    tenantId, provider: 'twilio', providerAccountId: twilioAccountSid, inboundDestinationCanonical: inboundDestination,
    lookupKey: campaignProviderIngressLookupKey('twilio', twilioAccountSid, inboundDestination),
  } });
  Object.assign(env, {
    NODE_ENV: 'development', TWILIO_ACCOUNT_SID: 'mock_crm', TWILIO_AUTH_TOKEN: 'mock_token', TWILIO_FROM_NUMBER: inboundDestination,
    CAMPAIGN_WEBHOOK_SECRET: 'synthetic-crm-webhook-secret',
  });
}, 60_000);

afterAll(async () => {
  await app?.close();
  await fixtureDb.$disconnect();
  await db.$disconnect();
});

describe('signed inbound STOP webhook', () => {
  it('recognizes the exact standard opt-out set without substring matches', () => {
    for (const keyword of ['STOP', 'STOPALL', 'UNSUBSCRIBE', 'CANCEL', 'END', 'QUIT', 'REVOKE', 'OPTOUT']) {
      expect(normalizeInboundKeyword(` ${keyword.toLowerCase()} `)).toBe(keyword);
    }
    for (const nearMiss of ['STOP NOW', 'STOPALL!', 'CANCEL PLEASE', 'ENDING', 'QUITTER', 'REVOKED', 'OPTOUT-NOW', 'UNSUBSCRIBE ME']) {
      expect(normalizeInboundKeyword(nearMiss)).toBeNull();
    }
  });
  it('explicitly blocks direct provider ingress instead of pretending the gateway HMAC is a Twilio signature', async () => {
    const response = await app.inject({ method: 'POST', url: '/v1/crm/webhooks/inbound', headers: { 'content-type': 'application/json' }, payload: inboundBody() });
    expect(response.statusCode).toBe(501);
    expect(JSON.parse(response.body)).toMatchObject({ error: 'DIRECT_PROVIDER_INBOUND_NOT_SUPPORTED' });
  });

  it('accepts native Twilio form signatures, rejects alteration/account mismatch, and replays MessageSid idempotently', async () => {
    Object.assign(env, { TWILIO_ACCOUNT_SID: twilioAccountSid, TWILIO_AUTH_TOKEN: twilioAuthToken, PUBLIC_API_URL: 'https://api.synthetic.carecommand.test' });
    const params = {
      AccountSid: twilioAccountSid,
      MessageSid: `SM${'2'.repeat(32)}`,
      To: inboundDestination,
      From: '+15559990001',
      Body: 'STOP',
    };
    const encoded = new URLSearchParams(params).toString();
    const altered = new URLSearchParams({ ...params, Body: 'STOP!' }).toString();
    expect((await app.inject({ method: 'POST', url: '/v1/crm/webhooks/inbound/twilio', headers: twilioHeaders(params), payload: altered })).statusCode).toBe(401);

    const otherAccount = { ...params, AccountSid: `AC${'3'.repeat(32)}`, MessageSid: `SM${'4'.repeat(32)}` };
    expect((await app.inject({ method: 'POST', url: '/v1/crm/webhooks/inbound/twilio', headers: twilioHeaders(otherAccount), payload: new URLSearchParams(otherAccount).toString() })).statusCode).toBe(401);

    const first = await app.inject({ method: 'POST', url: '/v1/crm/webhooks/inbound/twilio', headers: twilioHeaders(params), payload: encoded });
    const replay = await app.inject({ method: 'POST', url: '/v1/crm/webhooks/inbound/twilio', headers: twilioHeaders(params), payload: encoded });
    expect(first.statusCode).toBe(200);
    expect(first.headers['content-type']).toContain('text/xml');
    expect(first.body).toBe('<?xml version="1.0" encoding="UTF-8"?><Response></Response>');
    expect(replay.body).toBe(first.body);
    expect(await fixtureDb.campaignInboundEvent.count({ where: { provider: 'twilio', providerAccountId: twilioAccountSid, providerEventId: params.MessageSid } })).toBe(1);
    const stored = await fixtureDb.campaignInboundEvent.findFirstOrThrow({ where: { provider: 'twilio', providerAccountId: twilioAccountSid, providerEventId: params.MessageSid } });
    expect(await fixtureDb.auditEvent.count({ where: { tenantId, resource: 'campaignInboundEvent', resourceId: stored.id } })).toBe(1);

    const advancedOptOut = { ...params, MessageSid: `SM${'5'.repeat(32)}`, From: '+15559990002', Body: 'ARRET', OptOutType: 'STOP' };
    const advancedResponse = await app.inject({
      method: 'POST', url: '/v1/crm/webhooks/inbound/twilio', headers: twilioHeaders(advancedOptOut),
      payload: new URLSearchParams(advancedOptOut).toString(),
    });
    expect(advancedResponse.statusCode).toBe(200);
    const advancedHash = campaignDestinationHash(advancedOptOut.From, 'sms');
    expect(await fixtureDb.campaignDestinationSuppression.count({ where: { tenantId, destinationHash: advancedHash, active: true } })).toBe(2);

    const start = { ...advancedOptOut, MessageSid: `SM${'6'.repeat(32)}`, Body: 'START', OptOutType: 'START' };
    expect((await app.inject({ method: 'POST', url: '/v1/crm/webhooks/inbound/twilio', headers: twilioHeaders(start), payload: new URLSearchParams(start).toString() })).statusCode).toBe(200);
    expect(await fixtureDb.campaignDestinationSuppression.count({ where: { tenantId, destinationHash: advancedHash, active: true } })).toBe(2);
    expect((await fixtureDb.campaignInboundEvent.findFirstOrThrow({ where: { providerEventId: start.MessageSid } })).outcome).toBe('provider_start_requires_review');
    Object.assign(env, { TWILIO_ACCOUNT_SID: 'mock_crm', TWILIO_AUTH_TOKEN: 'mock_token', PUBLIC_API_URL: 'http://localhost:3001' });
  });

  it('binds native Twilio delivery callbacks to exact URL/form/account/message and audits replay collisions', async () => {
    Object.assign(env, { TWILIO_ACCOUNT_SID: twilioAccountSid, TWILIO_AUTH_TOKEN: twilioAuthToken, PUBLIC_API_URL: 'https://api.synthetic.carecommand.test' });
    const patient = await fixtureDb.patient.findFirstOrThrow({ where: { tenantId, phone: sharedSender } });
    const campaign = await fixtureDb.campaign.create({ data: { tenantId, name: 'Native callback', goal: 'synthetic', channels: [] } });
    const messageSid = `SM${randomUUID().replaceAll('-', '').slice(0, 32)}`;
    const delivery = await fixtureDb.campaignDelivery.create({ data: {
      tenantId, campaignId: campaign.id, patientId: patient.id, channel: 'sms', status: 'pending', provider: 'twilio',
      destinationHash: campaignDestinationHash(sharedSender, 'sms'), providerMessageId: messageSid,
    } });
    const intent = await fixtureDb.campaignProviderIntent.create({ data: {
      tenantId, campaignDeliveryId: delivery.id, patientId: patient.id, channel: 'sms',
      destinationHash: campaignDestinationHash(sharedSender, 'sms'), purpose: 'care_operations',
      contentHash: '9'.repeat(64), idempotencyKey: `native-callback-${randomUUID()}`, provider: 'twilio',
    } });
    await fixtureDb.campaignProviderIntent.update({ where: { id: intent.id }, data: {
      state: 'SUBMITTED', resultStatus: 'pending', providerMessageId: messageSid, submittedAt: new Date(),
    } });
    const params = { AccountSid: twilioAccountSid, MessageSid: messageSid, MessageStatus: 'delivered' };
    const payload = new URLSearchParams(params).toString();
    expect((await app.inject({
      method: 'POST', url: '/v1/crm/webhooks/delivery/twilio', headers: twilioHeaders(params), payload,
    })).statusCode).toBe(401);
    const path = '/v1/crm/webhooks/delivery/twilio';
    const first = await app.inject({ method: 'POST', url: path, headers: twilioHeaders(params, path), payload });
    const replay = await app.inject({ method: 'POST', url: path, headers: twilioHeaders(params, path), payload });
    expect(first.statusCode).toBe(200);
    expect(replay.json()).toMatchObject({ duplicate: true, matched: true });
    const altered = { ...params, ErrorCode: '99999' };
    const collision = await app.inject({
      method: 'POST', url: path, headers: twilioHeaders(altered, path), payload: new URLSearchParams(altered).toString(),
    });
    expect(collision.statusCode).toBe(409);
    expect(await fixtureDb.campaignDeliveryCallbackEvent.count({ where: {
      tenantId, campaignDeliveryId: delivery.id, provider: 'twilio', providerAccountId: twilioAccountSid,
    } })).toBe(1);
    expect(await fixtureDb.auditEvent.count({ where: {
      tenantId, action: 'campaign.delivery.callback_collision_rejected', resourceId: delivery.id,
    } })).toBe(1);
    Object.assign(env, { TWILIO_ACCOUNT_SID: 'mock_crm', TWILIO_AUTH_TOKEN: 'mock_token', PUBLIC_API_URL: 'http://localhost:3001' });
  });

  it('rejects missing, altered, and stale signatures before tenant resolution', async () => {
    const raw = inboundBody();
    const missing = await app.inject({ method: 'POST', url: inboundWebhookUrl, headers: { 'content-type': 'application/json' }, payload: raw });
    const altered = await app.inject({ method: 'POST', url: inboundWebhookUrl, headers: signedHeaders(raw.replace('STOP', 'STOP!')), payload: raw });
    const stale = await app.inject({ method: 'POST', url: inboundWebhookUrl, headers: signedHeaders(raw, Math.floor(Date.now() / 1000) - 301), payload: raw });
    expect([missing.statusCode, altered.statusCode, stale.statusCode]).toEqual([401, 401, 401]);
  });

  it('does not guess a tenant for unknown, inactive, or account/destination-mismatched mappings', async () => {
    const unknownAccount = inboundBody({ providerAccountId: 'AC_unknown' });
    expect((await app.inject({ method: 'POST', url: inboundWebhookUrl, headers: signedHeaders(unknownAccount), payload: unknownAccount })).statusCode).toBe(202);
    await fixtureDb.campaignProviderIngressMapping.update({ where: { id: mappingId }, data: { active: false } });
    const inactive = inboundBody();
    expect((await app.inject({ method: 'POST', url: inboundWebhookUrl, headers: signedHeaders(inactive), payload: inactive })).statusCode).toBe(202);
    await fixtureDb.campaignProviderIngressMapping.update({ where: { id: mappingId }, data: { active: true } });
    const wrongDestination = inboundBody({ to: '+15550002222' });
    expect((await app.inject({ method: 'POST', url: inboundWebhookUrl, headers: signedHeaders(wrongDestination), payload: wrongDestination })).statusCode).toBe(202);
  });

  it('matches exact keywords only and atomically suppresses the destination plus every matching identity', async () => {
    const phrase = inboundBody({ eventId: `phrase-${randomUUID()}`, from: '+15554445555', body: 'please STOP now' });
    const phraseResult = await app.inject({ method: 'POST', url: inboundWebhookUrl, headers: signedHeaders(phrase), payload: phrase });
    expect(phraseResult.statusCode).toBe(200);
    expect(JSON.parse(phraseResult.body).outcome).toBe('ignored_non_keyword');
    expect(await fixtureDb.campaignDestinationSuppression.count({ where: { tenantId, destinationHash: campaignDestinationHash('+15554445555', 'sms') } })).toBe(0);

    const queuedPatient = await fixtureDb.patient.findFirstOrThrow({ where: { tenantId, phone: sharedSender } });
    const queuedCampaign = await fixtureDb.campaign.create({ data: { tenantId, name: 'Queued before STOP', goal: 'synthetic', channels: [] } });
    const queuedDelivery = await fixtureDb.campaignDelivery.create({ data: {
      tenantId, campaignId: queuedCampaign.id, patientId: queuedPatient.id, channel: 'sms', status: 'pending',
      destinationHash: campaignDestinationHash(sharedSender, 'sms'),
    } });
    const stop = inboundBody({ eventId: `stop-${randomUUID()}`, body: '  unsubscribe  ' });
    const result = await app.inject({ method: 'POST', url: inboundWebhookUrl, headers: signedHeaders(stop), payload: stop });
    expect(result.statusCode).toBe(200);
    const stopResult = JSON.parse(result.body);
    expect(stopResult).toMatchObject({ outcome: 'suppressed', identityMatchCount: 3 });
    expect(await fixtureDb.campaignDestinationSuppression.count({ where: { tenantId, destinationHash: campaignDestinationHash(sharedSender, 'sms'), active: true } })).toBe(2);
    expect(await fixtureDb.communicationConsent.count({ where: { tenantId, status: 'opted_out' } })).toBe(6);
    expect(await fixtureDb.campaignSuppression.count({ where: { tenantId, active: true } })).toBe(6);
    expect((await fixtureDb.campaignDelivery.findUniqueOrThrow({ where: { id: queuedDelivery.id } })).status).toBe('suppressed');
    expect(await fixtureDb.auditEvent.count({ where: { tenantId, action: 'crm.inbound.opt_out_recorded', resourceId: stopResult.eventId } })).toBe(1);
    expect(await fixtureDb.businessEvent.count({ where: { tenantId, eventType: 'crm.inbound.opt_out_recorded', entityId: stopResult.eventId } })).toBe(1);
  });

  it('suppresses a destination even when no identity exists and completes duplicate concurrency once', async () => {
    const noIdentity = '+15556667777';
    const eventId = `concurrent-${randomUUID()}`;
    const raw = inboundBody({ eventId, from: noIdentity });
    const [a, b] = await Promise.all([
      app.inject({ method: 'POST', url: inboundWebhookUrl, headers: signedHeaders(raw), payload: raw }),
      app.inject({ method: 'POST', url: inboundWebhookUrl, headers: signedHeaders(raw), payload: raw }),
    ]);
    expect([a.statusCode, b.statusCode]).toEqual([200, 200]);
    expect([JSON.parse(a.body).duplicate, JSON.parse(b.body).duplicate].sort()).toEqual([false, true]);
    expect(await fixtureDb.campaignInboundEvent.count({ where: { provider, providerAccountId, providerEventId: eventId } })).toBe(1);
    expect(await fixtureDb.campaignDestinationSuppression.count({ where: { tenantId, destinationHash: campaignDestinationHash(noIdentity, 'sms') } })).toBe(2);
  });

  it('rolls back inbound evidence and suppression when mandatory audit persistence fails', async () => {
    const sender = '+15556660009';
    const providerEventId = `audit-rollback-${randomUUID()}`;
    const raw = inboundBody({ eventId: providerEventId, from: sender });
    await fixtureDb.$executeRawUnsafe(`
      CREATE FUNCTION crm_test_reject_inbound_audit() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW.action = 'crm.inbound.opt_out_recorded' THEN RAISE EXCEPTION 'synthetic audit failure'; END IF;
        RETURN NEW;
      END $$;
      CREATE TRIGGER crm_test_reject_inbound_audit BEFORE INSERT ON "AuditEvent"
      FOR EACH ROW EXECUTE FUNCTION crm_test_reject_inbound_audit();
    `);
    try {
      const response = await app.inject({ method: 'POST', url: inboundWebhookUrl, headers: signedHeaders(raw), payload: raw });
      expect(response.statusCode).toBe(500);
      expect(await fixtureDb.campaignInboundEvent.count({ where: { provider, providerAccountId, providerEventId } })).toBe(0);
      expect(await fixtureDb.campaignDestinationSuppression.count({ where: { tenantId, destinationHash: campaignDestinationHash(sender, 'sms') } })).toBe(0);
    } finally {
      await fixtureDb.$executeRawUnsafe(`
        DROP TRIGGER crm_test_reject_inbound_audit ON "AuditEvent";
        DROP FUNCTION crm_test_reject_inbound_audit();
      `);
    }
  });

  it('rolls back delivery callback state and its replay claim when mandatory audit persistence fails', async () => {
    const patient = await fixtureDb.patient.findFirstOrThrow({ where: { tenantId, phone: sharedSender } });
    const campaign = await fixtureDb.campaign.create({ data: { tenantId, name: 'Callback atomicity', goal: 'synthetic', channels: [] } });
    const providerMessageId = `SM${randomUUID().replaceAll('-', '').slice(0, 32)}`;
    const delivery = await fixtureDb.campaignDelivery.create({ data: {
      tenantId, campaignId: campaign.id, patientId: patient.id, channel: 'sms', status: 'pending', provider: 'twilio',
      destinationHash: campaignDestinationHash(sharedSender, 'sms'), providerMessageId,
    } });
    const intent = await fixtureDb.campaignProviderIntent.create({ data: {
      tenantId, campaignDeliveryId: delivery.id, patientId: patient.id, channel: 'sms',
      destinationHash: campaignDestinationHash(sharedSender, 'sms'), purpose: 'care_operations',
      contentHash: '7'.repeat(64), idempotencyKey: `callback-${randomUUID()}`, provider: 'twilio',
    } });
    await fixtureDb.campaignProviderIntent.update({ where: { id: intent.id }, data: {
      state: 'SUBMITTED', resultStatus: 'pending', providerMessageId, submittedAt: new Date(),
    } });
    await fixtureDb.$executeRawUnsafe(`
      CREATE FUNCTION crm_test_reject_delivery_audit() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW.action = 'campaign.delivery.failed' THEN RAISE EXCEPTION 'synthetic callback audit failure'; END IF;
        RETURN NEW;
      END $$;
      CREATE TRIGGER crm_test_reject_delivery_audit BEFORE INSERT ON "AuditEvent"
      FOR EACH ROW EXECUTE FUNCTION crm_test_reject_delivery_audit();
    `);
    const eventId = `delivery-${randomUUID()}`;
    const raw = JSON.stringify({ eventId, providerMessageId, status: 'failed' });
    const deliveryHeaders = {
      'content-type': 'application/json',
      'x-provider-signature': createHmac('sha256', env.CAMPAIGN_WEBHOOK_SECRET!).update(raw).digest('hex'),
    };
    try {
      const rejected = await app.inject({ method: 'POST', url: '/v1/crm/webhooks/delivery', headers: deliveryHeaders, payload: raw });
      expect(rejected.statusCode).toBe(500);
      expect((await fixtureDb.campaignDelivery.findUniqueOrThrow({ where: { id: delivery.id } })).status).toBe('pending');
      expect((await fixtureDb.campaignProviderIntent.findUniqueOrThrow({ where: { id: intent.id } })).resultStatus).toBe('pending');
      expect(await fixtureDb.campaignDeliveryCallbackEvent.count({ where: { providerEventId: eventId } })).toBe(0);
    } finally {
      await fixtureDb.$executeRawUnsafe(`
        DROP TRIGGER crm_test_reject_delivery_audit ON "AuditEvent";
        DROP FUNCTION crm_test_reject_delivery_audit();
      `);
    }
    const accepted = await app.inject({ method: 'POST', url: '/v1/crm/webhooks/delivery', headers: deliveryHeaders, payload: raw });
    expect(accepted.statusCode).toBe(200);
    expect((await fixtureDb.campaignDelivery.findUniqueOrThrow({ where: { id: delivery.id } })).failureReason).toBe('provider_delivery_failed');
    expect((await fixtureDb.campaignProviderIntent.findUniqueOrThrow({ where: { id: intent.id } })).failureReason).toBe('provider_delivery_failed');
  });

  it('completes a successful live callback atomically with sentAt, intent evidence, audit, and idempotent replay', async () => {
    const patient = await fixtureDb.patient.findFirstOrThrow({ where: { tenantId, phone: sharedSender } });
    const campaign = await fixtureDb.campaign.create({ data: {
      tenantId, name: 'Callback success', goal: 'synthetic', channels: [],
    } });
    const providerMessageId = `SM${randomUUID().replaceAll('-', '').slice(0, 32)}`;
    const delivery = await fixtureDb.campaignDelivery.create({ data: {
      tenantId, campaignId: campaign.id, patientId: patient.id, channel: 'sms', status: 'pending', provider: 'twilio',
      destinationHash: campaignDestinationHash(sharedSender, 'sms'), providerMessageId,
    } });
    const intent = await fixtureDb.campaignProviderIntent.create({ data: {
      tenantId, campaignDeliveryId: delivery.id, patientId: patient.id, channel: 'sms',
      destinationHash: campaignDestinationHash(sharedSender, 'sms'), purpose: 'care_operations',
      contentHash: '6'.repeat(64), idempotencyKey: `callback-success-${randomUUID()}`, provider: 'twilio',
    } });
    await fixtureDb.campaignProviderIntent.update({ where: { id: intent.id }, data: {
      state: 'SUBMITTED', resultStatus: 'pending', providerMessageId, submittedAt: new Date(),
    } });
    const eventId = `delivery-success-${randomUUID()}`;
    const raw = JSON.stringify({ eventId, providerMessageId, status: 'delivered' });
    const deliveryHeaders = {
      'content-type': 'application/json',
      'x-provider-signature': createHmac('sha256', env.CAMPAIGN_WEBHOOK_SECRET!).update(raw).digest('hex'),
    };
    const accepted = await app.inject({
      method: 'POST', url: '/v1/crm/webhooks/delivery', headers: deliveryHeaders, payload: raw,
    });
    expect(accepted.statusCode).toBe(200);
    expect(accepted.json()).toMatchObject({ received: true, duplicate: false, matched: true });
    const completedDelivery = await fixtureDb.campaignDelivery.findUniqueOrThrow({ where: { id: delivery.id } });
    const completedIntent = await fixtureDb.campaignProviderIntent.findUniqueOrThrow({ where: { id: intent.id } });
    expect(completedDelivery).toMatchObject({
      status: 'sent', providerMessageId, failureReason: null,
    });
    expect(completedDelivery.sentAt).toBeInstanceOf(Date);
    expect(completedIntent).toMatchObject({
      state: 'SUBMITTED', resultStatus: 'sent', providerMessageId, failureReason: null,
    });
    expect(completedIntent.completedAt).toBeInstanceOf(Date);
    expect(await fixtureDb.auditEvent.count({ where: {
      tenantId, action: 'campaign.delivery.sent', resource: 'campaignDelivery', resourceId: delivery.id,
      metadata: { equals: { providerStatusCode: 'sent' } },
    } })).toBe(1);
    expect(await fixtureDb.campaignDeliveryCallbackEvent.findUniqueOrThrow({
      where: { provider_providerAccountId_providerEventId: {
        provider: 'twilio', providerAccountId: env.TWILIO_ACCOUNT_SID!, providerEventId: eventId,
      } },
    })).toMatchObject({ tenantId, campaignDeliveryId: delivery.id, providerMessageId });

    const replay = await app.inject({
      method: 'POST', url: '/v1/crm/webhooks/delivery', headers: deliveryHeaders, payload: raw,
    });
    expect(replay.statusCode).toBe(200);
    expect(replay.json()).toMatchObject({ received: true, duplicate: true, matched: true });
    expect(await fixtureDb.auditEvent.count({ where: {
      tenantId, action: 'campaign.delivery.sent', resourceId: delivery.id,
    } })).toBe(1);

    const distinctEventRaw = JSON.stringify({
      eventId: `delivery-success-distinct-${randomUUID()}`, providerMessageId, status: 'sent',
    });
    expect((await app.inject({
      method: 'POST', url: '/v1/crm/webhooks/delivery',
      headers: {
        'content-type': 'application/json',
        'x-provider-signature': createHmac('sha256', env.CAMPAIGN_WEBHOOK_SECRET!).update(distinctEventRaw).digest('hex'),
      },
      payload: distinctEventRaw,
    })).statusCode).toBe(200);
    expect(await fixtureDb.auditEvent.count({ where: {
      tenantId, action: 'campaign.delivery.sent', resourceId: delivery.id,
    } })).toBe(1);
  });
});

describe('durable provider intent and tenant ownership', () => {
  it('enforces immutable intent bindings and forward-only provider states in PostgreSQL', async () => {
    const patient = await fixtureDb.patient.findFirstOrThrow({ where: { tenantId, phone: sharedSender } });
    const intent = await fixtureDb.campaignProviderIntent.create({ data: {
      tenantId, patientId: patient.id, channel: 'sms', destinationHash: '1'.repeat(64), purpose: 'care_operations',
      contentHash: '2'.repeat(64), idempotencyKey: `guard-${randomUUID()}`, provider: 'twilio',
    } });
    await expect(fixtureDb.campaignProviderIntent.update({ where: { id: intent.id }, data: {
      destinationHash: '3'.repeat(64),
    } })).rejects.toBeTruthy();
    await expect(fixtureDb.campaignProviderIntent.update({ where: { id: intent.id }, data: {
      state: 'SUBMITTED',
    } })).rejects.toBeTruthy();
    await fixtureDb.campaignProviderIntent.update({ where: { id: intent.id }, data: {
      state: 'SUBMITTED', resultStatus: 'pending', providerMessageId: `SM${'8'.repeat(32)}`, submittedAt: new Date(),
    } });
    await expect(fixtureDb.campaignProviderIntent.update({ where: { id: intent.id }, data: {
      state: 'CLAIMED',
    } })).rejects.toBeTruthy();
    await expect(fixtureDb.campaignProviderIntent.delete({ where: { id: intent.id } })).rejects.toBeTruthy();
  });

  it('STOP-before-intent makes zero provider submissions and purpose policy distinguishes identity marketing consent from provider DNC', async () => {
    const sharedPatient = await fixtureDb.patient.findFirstOrThrow({ where: { tenantId, phone: sharedSender } });
    const auditFor = (resourceId: string) => ({
      actorUserId: adminId, action: 'crm.lead.send_requested', resource: 'patient', resourceId, metadata: { test: true },
    });
    const marketing = await runWithJobTenantContext(tenantId, () => sendMessageUnscoped('sms', sharedSender, 'S', 'Message from Test Clinic. Marketing.\nReply STOP to opt out.', `m-${randomUUID()}`, {
      tenantId, purpose: 'crm_manual', patientId: sharedPatient.id, authorizationAudit: auditFor(sharedPatient.id),
    }), 'worker:test-crm-stop');
    expect(marketing.status).toBe('suppressed');
    expect(marketing.providerMessageId).toBeUndefined();
    const portalDnc = await runWithJobTenantContext(tenantId, () => sendMessageUnscoped('sms', sharedSender, 'OTP', 'synthetic code', `p-dnc-${randomUUID()}`, { tenantId, purpose: 'portal_authentication' }), 'worker:test-crm-stop');
    expect(portalDnc.status).toBe('suppressed');

    const identityOnlyPhone = '+15557770001';
    const identityOnly = await fixtureDb.patient.create({ data: { tenantId, branchId, firstName: 'Identity', lastName: 'Only', phone: identityOnlyPhone, lifecycleStage: 'NEW' } });
    await fixtureDb.communicationConsent.create({ data: { tenantId, patientId: identityOnly.id, channel: 'sms', status: 'opted_out', source: 'marketing_preference' } });
    const marketingIdentity = await runWithJobTenantContext(tenantId, () => sendMessageUnscoped('sms', identityOnlyPhone, 'S', 'Message from Test Clinic. Marketing.\nReply STOP to opt out.', `m-id-${randomUUID()}`, {
      tenantId, purpose: 'crm_manual', patientId: identityOnly.id, authorizationAudit: auditFor(identityOnly.id),
    }), 'worker:test-crm-stop');
    const portalIdentity = await runWithJobTenantContext(tenantId, () => sendMessageUnscoped('sms', identityOnlyPhone, 'OTP', 'synthetic code', `p-id-${randomUUID()}`, { tenantId, purpose: 'portal_authentication', patientId: identityOnly.id }), 'worker:test-crm-stop');
    expect(marketingIdentity.status).toBe('suppressed');
    expect(portalIdentity.status).toBe('sent');
    expect(portalIdentity.providerMessageId).toMatch(/^mock_/);
  });

  it('concurrent dispatch claims one submission and rejects key reuse with changed content or destination', async () => {
    const destination = '+15558889999';
    const key = `intent-${randomUUID()}`;
    const calls = await Promise.all(Array.from({ length: 8 }, () => runWithJobTenantContext(
      tenantId,
      () => sendMessageUnscoped('sms', destination, 'Subject', 'same body', key, { tenantId, purpose: 'care_operations' }),
      'worker:test-crm-intent',
    )));
    expect(new Set(calls.map(call => call.providerMessageId).filter(Boolean)).size).toBe(1);
    expect(calls.filter(call => call.providerMessageId).length).toBeGreaterThanOrEqual(1);
    expect(await fixtureDb.campaignProviderIntent.count({ where: { tenantId, idempotencyKey: key } })).toBe(1);
    const changed = await runWithJobTenantContext(tenantId, () => sendMessageUnscoped('sms', destination, 'Subject', 'changed body', key, { tenantId, purpose: 'care_operations' }), 'worker:test-crm-intent');
    const moved = await runWithJobTenantContext(tenantId, () => sendMessageUnscoped('sms', '+15558889998', 'Subject', 'same body', key, { tenantId, purpose: 'care_operations' }), 'worker:test-crm-intent');
    expect(changed.failureReason).toBe('idempotency_conflict');
    expect(moved.failureReason).toBe('idempotency_conflict');
  });

  it('intent-before-STOP permits only the committed submission and fences every later intent', async () => {
    const destination = '+15558880001';
    const key = `before-stop-${randomUUID()}`;
    const first = await runWithJobTenantContext(tenantId, () => sendMessageUnscoped('sms', destination, 'S', 'same body', key, { tenantId, purpose: 'care_operations' }), 'worker:test-crm-race');
    expect(first.status).toBe('sent');

    const stop = inboundBody({ eventId: `race-stop-${randomUUID()}`, from: destination });
    expect((await app.inject({ method: 'POST', url: inboundWebhookUrl, headers: signedHeaders(stop), payload: stop })).statusCode).toBe(200);
    const replay = await runWithJobTenantContext(tenantId, () => sendMessageUnscoped('sms', destination, 'S', 'same body', key, { tenantId, purpose: 'care_operations' }), 'worker:test-crm-race');
    const later = await runWithJobTenantContext(tenantId, () => sendMessageUnscoped('sms', destination, 'S', 'later body', `after-stop-${randomUUID()}`, { tenantId, purpose: 'care_operations' }), 'worker:test-crm-race');
    expect(replay.providerMessageId).toBe(first.providerMessageId);
    expect(later.status).toBe('suppressed');
    expect(await fixtureDb.campaignProviderIntent.count({ where: { tenantId, idempotencyKey: key } })).toBe(1);
  });

  it('rejects cross-tenant ownership links and fails closed without an RLS context', async () => {
    const foreignEventId = randomUUID();
    await expect(fixtureDb.campaignInboundEvent.create({ data: {
      id: foreignEventId, tenantId: otherTenantId, ingressMappingId: mappingId,
      provider, providerAccountId, providerEventId: `foreign-${randomUUID()}`,
      destinationHash: 'a'.repeat(64), senderHash: 'b'.repeat(64), payloadHash: 'c'.repeat(64), outcome: 'synthetic',
    } })).rejects.toMatchObject({ code: 'P2003' });
    await expect(fixtureDb.campaignDestinationSuppression.create({ data: {
      tenantId: otherTenantId, channel: 'sms', destinationHash: 'd'.repeat(64), reason: 'synthetic',
      sourceInboundEventId: (await fixtureDb.campaignInboundEvent.findFirstOrThrow({ where: { tenantId } })).id,
    } })).rejects.toMatchObject({ code: 'P2003' });

    const tenantAPatient = await fixtureDb.patient.findFirstOrThrow({ where: { tenantId } });
    const otherBranch = await fixtureDb.branch.create({ data: { tenantId: otherTenantId, name: 'Other', location: 'Synthetic' } });
    const otherPatient = await fixtureDb.patient.create({ data: { tenantId: otherTenantId, branchId: otherBranch.id, firstName: 'Other', lastName: 'Patient', lifecycleStage: 'NEW' } });
    const campaignA = await fixtureDb.campaign.create({ data: { tenantId, name: 'Tenant A campaign', goal: 'synthetic', channels: [] } });
    await expect(fixtureDb.campaignDelivery.create({ data: {
      tenantId: otherTenantId, campaignId: campaignA.id, patientId: otherPatient.id, channel: 'sms', status: 'pending',
    } })).rejects.toMatchObject({ code: 'P2003' });
    const deliveryA = await fixtureDb.campaignDelivery.create({ data: { tenantId, campaignId: campaignA.id, patientId: tenantAPatient.id, channel: 'sms', status: 'pending' } });
    await expect(fixtureDb.campaignProviderIntent.create({ data: {
      tenantId: otherTenantId, campaignDeliveryId: deliveryA.id, patientId: tenantAPatient.id, channel: 'sms', destinationHash: 'f'.repeat(64),
      purpose: 'crm_manual', contentHash: '1'.repeat(64), idempotencyKey: `foreign-${randomUUID()}`, provider: 'twilio',
    } })).rejects.toMatchObject({ code: 'P2003' });
    await expect(fixtureDb.campaignConsentEvidenceEvent.create({ data: {
      tenantId: otherTenantId, patientId: tenantAPatient.id, channel: 'sms', purpose: 'MARKETING', granted: true,
      policyVersion: 'cross-tenant', disclosureTextHash: '9'.repeat(64), evidenceReference: 'record:cross-tenant-proof',
      captureMethod: 'written', source: 'patient_written', jurisdiction: 'US-NY',
    } })).rejects.toMatchObject({ code: 'P2003' });
    const evidence = await fixtureDb.campaignConsentEvidenceEvent.create({ data: {
      tenantId, patientId: tenantAPatient.id, channel: 'sms', purpose: 'MARKETING', granted: true,
      policyVersion: 'immutable', disclosureTextHash: '8'.repeat(64), evidenceReference: 'record:immutable-proof',
      captureMethod: 'written', source: 'patient_written', jurisdiction: 'US-NY',
    } });
    await expect(fixtureDb.campaignConsentEvidenceEvent.update({ where: { id: evidence.id }, data: { jurisdiction: 'US-CA' } })).rejects.toBeTruthy();
    await expect(fixtureDb.campaignConsentEvidenceEvent.delete({ where: { id: evidence.id } })).rejects.toBeTruthy();
    expect(await db.campaignInboundEvent.findMany()).toEqual([]);
    expect(await db.campaignConsentEvidenceEvent.findMany()).toEqual([]);
    await expect(db.campaignDestinationSuppression.create({ data: { tenantId, channel: 'sms', destinationHash: 'e'.repeat(64), reason: 'no_context' } })).rejects.toBeTruthy();
    await expect(db.campaignConsentEvidenceEvent.create({ data: {
      tenantId, patientId: tenantAPatient.id, channel: 'sms', purpose: 'MARKETING', granted: false,
      captureMethod: 'revocation_request', source: 'patient_request',
    } })).rejects.toBeTruthy();
  });
});
