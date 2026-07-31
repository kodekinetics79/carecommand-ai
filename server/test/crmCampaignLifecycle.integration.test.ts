import 'dotenv/config';

import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';

const { buildApp } = await import('../app');
const { fixtureDb } = await import('./helpers/fixtureDb');
const { db } = await import('../lib/db');
const { env } = await import('../config/env');
const { campaignApprovalContentHash, effectiveCampaignQuietHours } = await import('../lib/campaigns');
const { isWithinQuietHours, runScheduledCampaigns } = await import('../modules/campaigns/jobs');
const { setMarketingIntentBoundaryTestHookForTests } = await import('../lib/commsProvider');
const { sendMessage } = await import('../lib/commsProvider');
const { setCampaignDispatchTestHookForTests } = await import('../lib/campaignDispatch');
const { runInTenantContext } = await import('../lib/tenantContext');

let app: FastifyInstance;
let tenantId: string;
let adminId: string;
let headers: Record<string, string>;
const originalTwilio = {
  accountSid: env.TWILIO_ACCOUNT_SID,
  authToken: env.TWILIO_AUTH_TOKEN,
  from: env.TWILIO_FROM_NUMBER,
  nodeEnv: env.NODE_ENV,
};

async function createCampaign(name: string, extra: Record<string, unknown> = {}) {
  const response = await app.inject({
    method: 'POST', url: '/v1/crm/campaigns', headers,
    payload: {
      name, campaignType: 'inactive_patient_reactivation', audienceType: 'inactive_patients',
      channel: 'sms', messageSubject: 'A safe reminder', messageTemplate: 'Hi {{firstName}}, please contact the clinic.',
      quietHours: quietWindowOutsideNow(),
      ...extra,
    },
  });
  expect(response.statusCode).toBe(201);
  return response.json() as { id: string; contentRevision: number };
}

function quietWindowOutsideNow(): { start: string; end: string } {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(new Date());
  const now = Number(parts.find(part => part.type === 'hour')?.value) * 60 + Number(parts.find(part => part.type === 'minute')?.value);
  const format = (minute: number) => `${String(Math.floor(minute / 60)).padStart(2, '0')}:${String(minute % 60).padStart(2, '0')}`;
  return { start: format((now + 60) % 1440), end: format((now + 61) % 1440) };
}

async function withRejectedAudit(action: string, operation: () => Promise<void>): Promise<void> {
  const suffix = randomUUID().replaceAll('-', '');
  const fn = `crm_test_reject_audit_${suffix}`;
  const trigger = `crm_test_reject_audit_trigger_${suffix}`;
  await fixtureDb.$executeRawUnsafe(`
    CREATE FUNCTION ${fn}() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF NEW.action = '${action}' THEN RAISE EXCEPTION 'synthetic lifecycle audit failure'; END IF;
      RETURN NEW;
    END $$;
    CREATE TRIGGER ${trigger} BEFORE INSERT ON "AuditEvent"
    FOR EACH ROW EXECUTE FUNCTION ${fn}();
  `);
  try { await operation(); } finally {
    await fixtureDb.$executeRawUnsafe(`DROP TRIGGER ${trigger} ON "AuditEvent"; DROP FUNCTION ${fn}();`);
  }
}

function marketingSend(leadId: string, destination: string, key = `marketing-${randomUUID()}`) {
  return runInTenantContext({ tenantId, actorId: 'worker:test-marketing', actorRole: 'WORKER', source: 'worker' }, () =>
    sendMessage('sms', destination, 'Reminder', 'Message from CRM lifecycle. Please contact us.\nReply STOP to opt out.', key, {
      tenantId, leadId, purpose: 'crm_manual',
    }));
}

beforeAll(async () => {
  Object.assign(env, {
    NODE_ENV: 'development', TWILIO_ACCOUNT_SID: 'mock_campaign_lifecycle',
    TWILIO_AUTH_TOKEN: 'mock_campaign_lifecycle', TWILIO_FROM_NUMBER: '+15550009999',
  });
  app = await buildApp();
  tenantId = randomUUID();
  await fixtureDb.tenant.create({ data: { id: tenantId, name: 'CRM lifecycle', slug: `crm-lifecycle-${tenantId.slice(0, 8)}` } });
  const branch = await fixtureDb.branch.create({ data: { tenantId, name: 'Main', location: 'Synthetic', timezone: 'America/New_York' } });
  const admin = await fixtureDb.user.create({ data: { tenantId, email: `admin-${tenantId}@test.invalid`, displayName: 'Admin', role: 'ADMIN' } });
  adminId = admin.id;
  await fixtureDb.tenantFeatureEntitlement.createMany({ data: [
    { tenantId, featureKey: 'campaign_automation', enabled: true, source: 'test' },
    { tenantId, featureKey: 'patient_crm', enabled: true, source: 'test' },
  ] });
  const patient = await fixtureDb.patient.create({ data: {
    tenantId, branchId: branch.id, firstName: 'Inactive', lastName: 'Patient', phone: '+15550123456',
    lifecycleStage: 'AT_RISK', lastVisitAt: new Date('2020-01-01T00:00:00Z'),
  } });
  await fixtureDb.campaignConsentEvidenceEvent.create({ data: {
    tenantId, patientId: patient.id, channel: 'sms', purpose: 'MARKETING', granted: true,
    policyVersion: 'pilot-v1', disclosureTextHash: 'c'.repeat(64), evidenceReference: `synthetic-${patient.id}`,
    captureMethod: 'written', source: 'patient_written', jurisdiction: 'US-NY', actorUserId: adminId,
  } });
  await fixtureDb.communicationConsent.create({ data: {
    tenantId, patientId: patient.id, channel: 'sms', status: 'opted_in', source: 'patient_written',
  } });
  const token = app.jwt.sign({ userId: adminId, tenantId, role: 'ADMIN', type: 'access' });
  headers = { authorization: `Bearer ${token}`, 'x-forwarded-for': '203.0.113.140' };
}, 60_000);

afterAll(async () => {
  setMarketingIntentBoundaryTestHookForTests(null);
  setCampaignDispatchTestHookForTests(null);
  Object.assign(env, {
    NODE_ENV: originalTwilio.nodeEnv, TWILIO_ACCOUNT_SID: originalTwilio.accountSid,
    TWILIO_AUTH_TOKEN: originalTwilio.authToken, TWILIO_FROM_NUMBER: originalTwilio.from,
  });
  await fixtureDb.tenant.delete({ where: { id: tenantId } }).catch(() => {});
  await app?.close();
  await fixtureDb.$disconnect();
  await db.$disconnect();
});

describe('CRM campaign revision-bound lifecycle', () => {
  it('binds approval to the exact revision and blocks post-approval content mutation', async () => {
    const campaign = await createCampaign('Revision binding');
    const approved = await app.inject({ method: 'POST', url: `/v1/crm/campaigns/${campaign.id}/approve`, headers });
    expect(approved.statusCode).toBe(200);
    expect(approved.json()).toMatchObject({ status: 'SCHEDULED', contentRevision: 1, approvedRevision: 1, approvalCurrent: true });

    const edit = await app.inject({ method: 'PATCH', url: `/v1/crm/campaigns/${campaign.id}`, headers, payload: { messageTemplate: 'Changed after approval' } });
    expect(edit.statusCode).toBe(409);
    const direct = await fixtureDb.campaign.update({ where: { id: campaign.id }, data: { messageTemplate: 'Direct unsafe mutation' } }).then(() => null, error => error);
    expect(direct).toBeTruthy();
  });

  it('serializes edit-vs-approve and preserves a current approval invariant', async () => {
    const campaign = await createCampaign('Edit approval race');
    const [edit, approve] = await Promise.all([
      app.inject({ method: 'PATCH', url: `/v1/crm/campaigns/${campaign.id}`, headers, payload: { messageTemplate: 'Race-safe revision two' } }),
      app.inject({ method: 'POST', url: `/v1/crm/campaigns/${campaign.id}/approve`, headers }),
    ]);
    expect([edit.statusCode, approve.statusCode].every(code => code === 200 || code === 409)).toBe(true);
    const row = await fixtureDb.campaign.findUniqueOrThrow({ where: { id: campaign.id } });
    if (row.status === 'SCHEDULED') {
      expect(row.approvedRevision).toBe(row.contentRevision);
      expect(row.approvedContentHash).toBe(campaignApprovalContentHash(row));
    } else {
      expect(row.status).toBe('APPROVAL_REQUIRED');
      expect(row.approvedContentHash).toBeNull();
    }
  });

  it('allows exactly one concurrent launch and guards pause/cancel terminal transitions', async () => {
    const campaign = await createCampaign('Concurrent launch');
    expect((await app.inject({ method: 'POST', url: `/v1/crm/campaigns/${campaign.id}/approve`, headers })).statusCode).toBe(200);
    const launches = await Promise.all([
      app.inject({ method: 'POST', url: `/v1/crm/campaigns/${campaign.id}/launch`, headers, payload: {} }),
      app.inject({ method: 'POST', url: `/v1/crm/campaigns/${campaign.id}/launch`, headers, payload: {} }),
    ]);
    expect(launches.map(result => result.statusCode).sort()).toEqual([200, 409]);
    expect((await fixtureDb.campaign.findUniqueOrThrow({ where: { id: campaign.id } })).status).toBe('ACTIVE');
    expect((await app.inject({ method: 'POST', url: `/v1/crm/campaigns/${campaign.id}/pause`, headers })).statusCode).toBe(200);
    expect((await app.inject({ method: 'POST', url: `/v1/crm/campaigns/${campaign.id}/pause`, headers })).statusCode).toBe(409);
    expect((await app.inject({ method: 'POST', url: `/v1/crm/campaigns/${campaign.id}/cancel`, headers })).statusCode).toBe(200);
    expect((await app.inject({ method: 'POST', url: `/v1/crm/campaigns/${campaign.id}/launch`, headers, payload: {} })).statusCode).toBe(409);
    expect((await app.inject({ method: 'POST', url: `/v1/crm/campaigns/${campaign.id}/cancel`, headers })).statusCode).toBe(409);
  });

  it('claims a due scheduled campaign once across concurrent scheduler runs', async () => {
    const campaign = await createCampaign('Scheduled race', { scheduledAt: new Date(Date.now() - 60_000).toISOString() });
    expect((await app.inject({ method: 'POST', url: `/v1/crm/campaigns/${campaign.id}/approve`, headers })).statusCode).toBe(200);
    const [first, second] = await Promise.all([
      runScheduledCampaigns(new Date(), tenantId),
      runScheduledCampaigns(new Date(), tenantId),
    ]);
    expect(first.dispatched + second.dispatched).toBe(1);
    expect((await fixtureDb.campaign.findUniqueOrThrow({ where: { id: campaign.id } })).status).toBe('ACTIVE');
  });

  it('reconciles a scheduler dispatch exception to FAILED with mandatory evidence', async () => {
    const campaign = await createCampaign('Scheduled failure', { scheduledAt: new Date(Date.now() - 60_000).toISOString() });
    expect((await app.inject({ method: 'POST', url: `/v1/crm/campaigns/${campaign.id}/approve`, headers })).statusCode).toBe(200);
    setCampaignDispatchTestHookForTests(async () => {
      setCampaignDispatchTestHookForTests(null);
      throw new Error('synthetic_scheduler_dispatch_failure');
    });
    const result = await runScheduledCampaigns(new Date(), tenantId);
    setCampaignDispatchTestHookForTests(null);
    expect(result.skipped).toBeGreaterThanOrEqual(1);
    expect((await fixtureDb.campaign.findUniqueOrThrow({ where: { id: campaign.id } })).status).toBe('FAILED');
    expect(await fixtureDb.auditEvent.count({ where: { tenantId, resourceId: campaign.id, action: 'campaign.scheduled_run_failed' } })).toBe(1);
  });

  it('reconciles a manual launch exception to FAILED with mandatory evidence', async () => {
    const campaign = await createCampaign('Manual failure');
    expect((await app.inject({ method: 'POST', url: `/v1/crm/campaigns/${campaign.id}/approve`, headers })).statusCode).toBe(200);
    setCampaignDispatchTestHookForTests(async () => {
      setCampaignDispatchTestHookForTests(null);
      throw new Error('synthetic_manual_dispatch_failure');
    });
    expect((await app.inject({ method: 'POST', url: `/v1/crm/campaigns/${campaign.id}/launch`, headers, payload: {} })).statusCode).toBe(500);
    setCampaignDispatchTestHookForTests(null);
    expect((await fixtureDb.campaign.findUniqueOrThrow({ where: { id: campaign.id } })).status).toBe('FAILED');
    expect(await fixtureDb.auditEvent.count({ where: { tenantId, resourceId: campaign.id, action: 'campaign.launch_failed' } })).toBe(1);
  });

  it('linearizes pause before marketing provider-intent creation', async () => {
    const campaign = await createCampaign('Pause intent fence');
    expect((await app.inject({ method: 'POST', url: `/v1/crm/campaigns/${campaign.id}/approve`, headers })).statusCode).toBe(200);
    let pauseStatus = 0;
    setMarketingIntentBoundaryTestHookForTests(async () => {
      setMarketingIntentBoundaryTestHookForTests(null);
      pauseStatus = (await app.inject({ method: 'POST', url: `/v1/crm/campaigns/${campaign.id}/pause`, headers })).statusCode;
    });
    const launch = await app.inject({ method: 'POST', url: `/v1/crm/campaigns/${campaign.id}/launch`, headers, payload: {} });
    setMarketingIntentBoundaryTestHookForTests(null);
    expect(launch.statusCode).toBe(200);
    expect(pauseStatus).toBe(200);
    expect((await fixtureDb.campaign.findUniqueOrThrow({ where: { id: campaign.id } })).status).toBe('PAUSED');
    const deliveries = await fixtureDb.campaignDelivery.findMany({ where: { tenantId, campaignId: campaign.id }, select: { id: true } });
    expect(await fixtureDb.campaignProviderIntent.count({ where: { tenantId, campaignDeliveryId: { in: deliveries.map(row => row.id) } } })).toBe(0);
  });

  it('linearizes cancel before marketing provider-intent creation', async () => {
    const campaign = await createCampaign('Cancel intent fence');
    expect((await app.inject({ method: 'POST', url: `/v1/crm/campaigns/${campaign.id}/approve`, headers })).statusCode).toBe(200);
    let cancelStatus = 0;
    setMarketingIntentBoundaryTestHookForTests(async () => {
      setMarketingIntentBoundaryTestHookForTests(null);
      cancelStatus = (await app.inject({ method: 'POST', url: `/v1/crm/campaigns/${campaign.id}/cancel`, headers })).statusCode;
    });
    expect((await app.inject({ method: 'POST', url: `/v1/crm/campaigns/${campaign.id}/launch`, headers, payload: {} })).statusCode).toBe(200);
    setMarketingIntentBoundaryTestHookForTests(null);
    expect(cancelStatus).toBe(200);
    expect((await fixtureDb.campaign.findUniqueOrThrow({ where: { id: campaign.id } })).status).toBe('CANCELLED');
    const deliveries = await fixtureDb.campaignDelivery.findMany({ where: { tenantId, campaignId: campaign.id }, select: { id: true } });
    expect(await fixtureDb.campaignProviderIntent.count({ where: { tenantId, campaignDeliveryId: { in: deliveries.map(row => row.id) } } })).toBe(0);
  });

  it('rolls back approval and mapping authority when mandatory audit persistence fails', async () => {
    const campaign = await createCampaign('Audit rollback');
    await withRejectedAudit('campaign.approved', async () => {
      const response = await app.inject({ method: 'POST', url: `/v1/crm/campaigns/${campaign.id}/approve`, headers });
      expect(response.statusCode).toBe(500);
    });
    expect(await fixtureDb.campaign.findUniqueOrThrow({ where: { id: campaign.id } })).toMatchObject({
      status: 'APPROVAL_REQUIRED', approvedByUserId: null, approvedRevision: null,
    });
    expect((await app.inject({ method: 'POST', url: `/v1/crm/campaigns/${campaign.id}/approve`, headers })).statusCode).toBe(200);
    await withRejectedAudit('campaign.launched', async () => {
      expect((await app.inject({ method: 'POST', url: `/v1/crm/campaigns/${campaign.id}/launch`, headers, payload: {} })).statusCode).toBe(500);
    });
    expect((await fixtureDb.campaign.findUniqueOrThrow({ where: { id: campaign.id } })).status).toBe('SCHEDULED');
    expect(await fixtureDb.campaignProviderIntent.count({ where: { tenantId, campaignDelivery: { campaignId: campaign.id } } })).toBe(0);
    expect((await app.inject({ method: 'POST', url: `/v1/crm/campaigns/${campaign.id}/launch`, headers, payload: {} })).statusCode).toBe(200);
    await withRejectedAudit('campaign.paused', async () => {
      expect((await app.inject({ method: 'POST', url: `/v1/crm/campaigns/${campaign.id}/pause`, headers })).statusCode).toBe(500);
    });
    expect((await fixtureDb.campaign.findUniqueOrThrow({ where: { id: campaign.id } })).status).toBe('ACTIVE');
    await withRejectedAudit('campaign.cancelled', async () => {
      expect((await app.inject({ method: 'POST', url: `/v1/crm/campaigns/${campaign.id}/cancel`, headers })).statusCode).toBe(500);
    });
    expect((await fixtureDb.campaign.findUniqueOrThrow({ where: { id: campaign.id } })).status).toBe('ACTIVE');

    const account = `synthetic-${randomUUID()}`;
    await withRejectedAudit('crm.provider_ingress_mapping.created', async () => {
      const response = await app.inject({ method: 'POST', url: '/v1/crm/provider-ingress-mappings', headers, payload: {
        provider: 'internal_hmac_gateway', providerAccountId: account, inboundDestination: '+15550999991',
      } });
      expect(response.statusCode).toBe(500);
    });
    expect(await fixtureDb.campaignProviderIngressMapping.count({ where: { providerAccountId: account } })).toBe(0);

    const mapping = await fixtureDb.campaignProviderIngressMapping.create({ data: {
      tenantId, provider: 'internal_hmac_gateway', providerAccountId: account,
      inboundDestinationCanonical: '+15550999992', lookupKey: 'a'.repeat(64),
    } });
    await withRejectedAudit('crm.provider_ingress_mapping.deactivated', async () => {
      const response = await app.inject({ method: 'PATCH', url: `/v1/crm/provider-ingress-mappings/${mapping.id}`, headers, payload: { active: false } });
      expect(response.statusCode).toBe(500);
    });
    expect((await fixtureDb.campaignProviderIngressMapping.findUniqueOrThrow({ where: { id: mapping.id } })).active).toBe(true);
  });

  it('uses clinic timezone for quiet hours and blocks unsupported campaign channels truthfully', async () => {
    const instant = new Date('2026-01-15T02:30:00Z'); // 21:30 previous day in New York
    expect(isWithinQuietHours({ start: '20:00', end: '22:00' }, instant, 'America/New_York')).toBe(true);
    expect(isWithinQuietHours({ start: '20:00', end: '22:00' }, instant, 'America/Los_Angeles')).toBe(false);
    expect(isWithinQuietHours({ start: '20:00', end: '22:00' }, instant, null)).toBe(true);
    expect(effectiveCampaignQuietHours(null)).toEqual({ start: '21:00', end: '08:00' });

    for (const channel of ['email', 'whatsapp', 'voice']) {
      const response = await app.inject({
        method: 'POST', url: '/v1/crm/campaigns', headers,
        payload: { name: `Unsupported ${channel}`, campaignType: 'custom', audienceType: 'inactive_patients', channel },
      });
      expect(response.statusCode).toBe(400);
      expect(response.json().message).toContain(`campaign_${channel}`);
    }
    const readiness = (await app.inject({ method: 'GET', url: '/v1/crm/provider-status', headers })).json() as { supportedChannels: string[]; unsupportedChannels: string[] };
    expect(readiness.supportedChannels).toEqual(['sms']);
    expect(readiness.unsupportedChannels).toEqual(expect.arrayContaining(['email', 'voice', 'whatsapp']));

    const ambiguous = await createCampaign('Ambiguous timezone');
    expect((await app.inject({ method: 'POST', url: `/v1/crm/campaigns/${ambiguous.id}/approve`, headers })).statusCode).toBe(200);
    const branchPrefix = `Timezone regression ${randomUUID()}`;
    await fixtureDb.branch.createMany({ data: Array.from({ length: 55 }, (_, index) => ({
      tenantId, name: `${branchPrefix} ${index}`, location: 'Synthetic', timezone: 'America/New_York',
    })) });
    await fixtureDb.branch.create({ data: { tenantId, name: `${branchPrefix} Pacific`, location: 'Synthetic', timezone: 'America/Los_Angeles' } });
    try {
      const blocked = await app.inject({ method: 'POST', url: `/v1/crm/campaigns/${ambiguous.id}/launch`, headers, payload: {} });
      expect(blocked.statusCode).toBe(409);
      expect(blocked.json().message).toContain('unambiguous active-branch timezone');
    } finally {
      await fixtureDb.branch.updateMany({ where: { tenantId, name: { startsWith: branchPrefix } }, data: { active: false } });
    }
  });

  it('requires retained marketing proof, honors revocation, and never shares consent by destination', async () => {
    const phone = '+15550770001';
    const lead = await fixtureDb.lead.create({ data: {
      tenantId, name: 'Consent Lead', phone, channel: 'SMS', service: 'General', stage: 'NEW', source: 'test',
    } });
    const forged = await app.inject({ method: 'POST', url: '/v1/crm/consent', headers, payload: {
      leadId: lead.id, channel: 'sms', status: 'opted_in', source: 'staff',
    } });
    expect(forged.statusCode).toBe(400);
    const commonEvidence = {
      policyVersion: 'purpose-test-v1', disclosureTextHash: '7'.repeat(64), evidenceReference: `purpose-${lead.id}`,
      captureMethod: 'written', evidenceSource: 'patient_written', jurisdiction: 'US-NY',
    };
    expect((await app.inject({ method: 'POST', url: '/v1/crm/consent', headers, payload: {
      leadId: lead.id, channel: 'sms', status: 'opted_in', purpose: 'CARE_COORDINATION', ...commonEvidence,
    } })).statusCode).toBe(400);
    expect((await app.inject({ method: 'POST', url: '/v1/crm/consent', headers, payload: {
      leadId: lead.id, channel: 'voice', status: 'opted_in', purpose: 'MARKETING', ...commonEvidence,
    } })).statusCode).toBe(400);
    expect((await marketingSend(lead.id, phone)).status).toBe('suppressed');

    const grantPayload = {
      leadId: lead.id, channel: 'sms', status: 'opted_in', purpose: 'MARKETING',
      policyVersion: 'sms-marketing-v1', disclosureTextHash: 'd'.repeat(64), evidenceReference: `written-${lead.id}`,
      captureMethod: 'written', evidenceSource: 'patient_written', jurisdiction: 'US-NY',
      occurredAt: new Date().toISOString(),
    };
    await withRejectedAudit('consent.marketing_granted', async () => {
      expect((await app.inject({ method: 'POST', url: '/v1/crm/consent', headers, payload: grantPayload })).statusCode).toBe(500);
    });
    expect(await fixtureDb.campaignConsentEvidenceEvent.count({ where: { tenantId, leadId: lead.id } })).toBe(0);
    expect(await fixtureDb.communicationConsent.count({ where: { tenantId, leadId: lead.id, channel: 'sms' } })).toBe(0);
    const granted = await app.inject({ method: 'POST', url: '/v1/crm/consent', headers, payload: grantPayload });
    expect(granted.statusCode).toBe(201);
    expect((await marketingSend(lead.id, phone)).status).toBe('sent');

    const sameDestination = await fixtureDb.lead.create({ data: {
      tenantId, name: 'No Shared Authority', phone, channel: 'SMS', service: 'General', stage: 'NEW', source: 'test',
    } });
    expect((await marketingSend(sameDestination.id, phone)).status).toBe('suppressed');

    const revoked = await app.inject({ method: 'POST', url: '/v1/crm/consent', headers, payload: {
      leadId: lead.id, channel: 'sms', status: 'opted_out',
    } });
    expect(revoked.statusCode).toBe(201);
    expect((await marketingSend(lead.id, phone)).status).toBe('suppressed');

    const legacyPatient = await fixtureDb.patient.create({ data: {
      tenantId, branchId: (await fixtureDb.branch.findFirstOrThrow({ where: { tenantId, active: true } })).id,
      firstName: 'Legacy', lastName: 'Grant', phone: '+15550770002', lifecycleStage: 'NEW',
    } });
    await fixtureDb.consentEvent.create({ data: { tenantId, patientId: legacyPatient.id, purpose: 'SMS', granted: true, source: 'legacy' } });
    const legacyResult = await runInTenantContext({ tenantId, actorId: 'worker:test-marketing', actorRole: 'WORKER', source: 'worker' }, () =>
      sendMessage('sms', legacyPatient.phone!, 'Reminder', 'Message from CRM lifecycle. Hello.\nReply STOP to opt out.', `legacy-${randomUUID()}`, {
        tenantId, patientId: legacyPatient.id, purpose: 'crm_manual',
      }));
    expect(legacyResult.status).toBe('suppressed');

    const beforeUnsupported = await fixtureDb.campaignProviderIntent.count({ where: { tenantId } });
    for (const channel of ['email', 'whatsapp', 'voice'] as const) {
      const destination = channel === 'email' ? 'consent@example.invalid' : phone;
      const result = await runInTenantContext({ tenantId, actorId: 'worker:test-marketing', actorRole: 'WORKER', source: 'worker' }, () =>
        sendMessage(channel, destination, 'Reminder', 'Message from CRM lifecycle. Hello.\nReply STOP to opt out.', `unsupported-${channel}-${randomUUID()}`, {
          tenantId, leadId: lead.id, purpose: 'crm_manual',
        }));
      expect(result.status).toBe('failed');
      expect(result.failureReason).toContain(`campaign_${channel}`);
    }
    expect(await fixtureDb.campaignProviderIntent.count({ where: { tenantId } })).toBe(beforeUnsupported);
  });

  it('makes lead-send authorization audit mandatory before provider intent', async () => {
    const lead = await fixtureDb.lead.create({ data: {
      tenantId, name: 'Audited Lead', phone: '+15550770009', channel: 'SMS', service: 'General', stage: 'NEW', source: 'test',
    } });
    expect((await app.inject({ method: 'POST', url: '/v1/crm/consent', headers, payload: {
      leadId: lead.id, channel: 'sms', status: 'opted_in', purpose: 'MARKETING',
      policyVersion: 'sms-marketing-v1', disclosureTextHash: 'e'.repeat(64), evidenceReference: `written-${lead.id}`,
      captureMethod: 'written', evidenceSource: 'patient_written', jurisdiction: 'US-NY',
    } })).statusCode).toBe(201);
    const before = await fixtureDb.campaignProviderIntent.count({ where: { tenantId } });
    await withRejectedAudit('crm.lead.send_requested', async () => {
      const response = await app.inject({
        method: 'POST', url: `/v1/crm/leads/${lead.id}/send`, headers,
        payload: { cta: 'send_follow_up', channel: 'sms' },
      });
      expect(response.statusCode).toBe(500);
    });
    expect(await fixtureDb.campaignProviderIntent.count({ where: { tenantId } })).toBe(before);
  });
});
