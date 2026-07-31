import 'dotenv/config';

import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';

const { buildApp } = await import('../app');
const { fixtureDb } = await import('./helpers/fixtureDb');
const { db } = await import('../lib/db');
const { env } = await import('../config/env');
const { campaignApprovalContentHash, campaignDestinationFenceKey, campaignDestinationHash, campaignMessageContentHash, effectiveCampaignQuietHours, campaignIsWithinQuietHours } = await import('../lib/campaigns');
const { isWithinQuietHours, runScheduledCampaigns, reconcileCampaignProviderIntents } = await import('../modules/campaigns/jobs');
const { setMarketingIntentBoundaryTestHookForTests, setCampaignProviderBoundaryTestHookForTests } = await import('../lib/commsProvider');
const { sendMessage } = await import('../lib/commsProvider');
const { dispatchCampaign, setCampaignDispatchTestHookForTests } = await import('../lib/campaignDispatch');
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

async function withDeadline<T>(operation: Promise<T>, label: string, timeoutMs = 2_500): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      operation,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label}_deadlock_timeout`)), timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function waitForAdvisoryLockHeld(key: string): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt++) {
    const held = await fixtureDb.$transaction(async tx => {
      const [result] = await tx.$queryRaw<Array<{ acquired: boolean }>>`
        SELECT pg_try_advisory_xact_lock(hashtextextended(${key}, 0)) AS acquired
      `;
      return result?.acquired === false;
    });
    if (held) return;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  throw new Error(`advisory_lock_not_observed:${key}`);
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
      authorizationAudit: {
        actorUserId: adminId, action: 'crm.lead.send_requested', resource: 'lead', resourceId: leadId,
        metadata: { test: true },
      },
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
    policyVersion: 'pilot-v1', disclosureTextHash: 'c'.repeat(64), evidenceReference: `record:${patient.id}`,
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
  setCampaignProviderBoundaryTestHookForTests(null);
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
  it('returns role-aware permissions and actions for every campaign response, including FAILED cancellation', async () => {
    const roleNames = ['OWNER', 'ADMIN', 'MANAGER', 'BILLING', 'FRONT_DESK', 'PROVIDER', 'ANALYST', 'COMPLIANCE_OFFICER', 'AUDITOR'] as const;
    const actors = new Map<string, { headers: Record<string, string>; userId: string }>();
    for (const role of roleNames) {
      const user = role === 'ADMIN'
        ? { id: adminId }
        : await fixtureDb.user.create({ data: {
            tenantId, role, displayName: `${role} campaign matrix`,
            email: `${role.toLowerCase()}-${randomUUID()}@test.invalid`,
          } });
      const token = app.jwt.sign({ userId: user.id, tenantId, role, type: 'access' });
      actors.set(role, { userId: user.id, headers: { authorization: `Bearer ${token}` } });
    }

    const created = await createCampaign(`Role matrix ${randomUUID()}`);
    for (const role of roleNames) {
      const actor = actors.get(role)!;
      const canWrite = ['OWNER', 'ADMIN', 'MANAGER', 'BILLING', 'FRONT_DESK'].includes(role);
      const canAuthorize = ['OWNER', 'ADMIN', 'MANAGER', 'BILLING'].includes(role);
      const readinessResponse = await app.inject({ method: 'GET', url: '/v1/crm/provider-status', headers: actor.headers });
      expect(readinessResponse.statusCode).toBe(200);
      expect(readinessResponse.json().permissions).toEqual({
        canCreateCampaign: canWrite,
        canEditDrafts: canWrite,
        canAuthorizeCampaigns: canAuthorize,
      });

      const detailResponse = await app.inject({ method: 'GET', url: `/v1/crm/campaigns/${created.id}`, headers: actor.headers });
      expect(detailResponse.statusCode).toBe(200);
      expect(detailResponse.json().allowedActions).toEqual([
        ...(canWrite ? ['edit', 'generate_draft'] : []),
        ...(canAuthorize ? ['approve', 'cancel'] : []),
      ]);
    }

    const frontDesk = actors.get('FRONT_DESK')!;
    const frontDeskCreate = await app.inject({
      method: 'POST', url: '/v1/crm/campaigns', headers: frontDesk.headers,
      payload: {
        name: `Front desk draft ${randomUUID()}`, campaignType: 'inactive_patient_reactivation',
        audienceType: 'inactive_patients', channel: 'sms',
      },
    });
    expect(frontDeskCreate.statusCode).toBe(201);
    expect(frontDeskCreate.json().allowedActions).toEqual(['edit', 'generate_draft']);
    expect((await app.inject({
      method: 'POST', url: '/v1/crm/campaigns', headers: actors.get('PROVIDER')!.headers,
      payload: { name: 'Provider must not create', campaignType: 'custom', audienceType: 'inactive_patients', channel: 'sms' },
    })).statusCode).toBe(403);

    expect((await app.inject({ method: 'POST', url: `/v1/crm/campaigns/${created.id}/approve`, headers })).statusCode).toBe(200);
    await fixtureDb.campaign.update({ where: { id: created.id }, data: { status: 'ACTIVE' } });
    await fixtureDb.campaign.update({ where: { id: created.id }, data: { status: 'FAILED' } });
    for (const role of roleNames) {
      const canAuthorize = ['OWNER', 'ADMIN', 'MANAGER', 'BILLING'].includes(role);
      const detail = await app.inject({ method: 'GET', url: `/v1/crm/campaigns/${created.id}`, headers: actors.get(role)!.headers });
      expect(detail.statusCode).toBe(200);
      expect(detail.json().allowedActions).toEqual(canAuthorize ? ['cancel'] : []);
    }
    const failedCancel = await app.inject({ method: 'POST', url: `/v1/crm/campaigns/${created.id}/cancel`, headers: actors.get('BILLING')!.headers });
    expect(failedCancel.statusCode).toBe(200);
    expect(failedCancel.json()).toMatchObject({ status: 'CANCELLED', allowedActions: [] });
  });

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

  it('leaves an interrupted scheduler campaign recoverable with mandatory evidence', async () => {
    const campaign = await createCampaign('Scheduled failure', { scheduledAt: new Date(Date.now() - 60_000).toISOString() });
    expect((await app.inject({ method: 'POST', url: `/v1/crm/campaigns/${campaign.id}/approve`, headers })).statusCode).toBe(200);
    setCampaignDispatchTestHookForTests(async () => {
      setCampaignDispatchTestHookForTests(null);
      throw new Error('synthetic_scheduler_dispatch_failure');
    });
    const result = await runScheduledCampaigns(new Date(), tenantId);
    setCampaignDispatchTestHookForTests(null);
    expect(result.skipped).toBeGreaterThanOrEqual(1);
    expect((await fixtureDb.campaign.findUniqueOrThrow({ where: { id: campaign.id } })).status).toBe('ACTIVE');
    expect(await fixtureDb.auditEvent.count({ where: { tenantId, resourceId: campaign.id, action: 'campaign.scheduled_run_interrupted' } })).toBe(1);
  });

  it('leaves an interrupted manual launch recoverable with mandatory evidence', async () => {
    const campaign = await createCampaign('Manual failure');
    expect((await app.inject({ method: 'POST', url: `/v1/crm/campaigns/${campaign.id}/approve`, headers })).statusCode).toBe(200);
    setCampaignDispatchTestHookForTests(async () => {
      setCampaignDispatchTestHookForTests(null);
      throw new Error('synthetic_manual_dispatch_failure');
    });
    expect((await app.inject({ method: 'POST', url: `/v1/crm/campaigns/${campaign.id}/launch`, headers, payload: {} })).statusCode).toBe(500);
    setCampaignDispatchTestHookForTests(null);
    expect((await fixtureDb.campaign.findUniqueOrThrow({ where: { id: campaign.id } })).status).toBe('ACTIVE');
    expect(await fixtureDb.auditEvent.count({ where: { tenantId, resourceId: campaign.id, action: 'campaign.launch_interrupted' } })).toBe(1);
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

  it.each(['pause', 'cancel'] as const)(
    'completes claim-before-%s with the global campaign-first lock order and no deadlock timeout',
    async action => {
      const campaign = await createCampaign(`Claim before ${action}`);
      expect((await app.inject({ method: 'POST', url: `/v1/crm/campaigns/${campaign.id}/approve`, headers })).statusCode).toBe(200);
      let mutationStatus = 0;
      let mutationStarted = false;
      setCampaignProviderBoundaryTestHookForTests(async stage => {
        if (stage !== 'claim_committed' || mutationStarted) return;
        mutationStarted = true;
        const response = await withDeadline(
          app.inject({ method: 'POST', url: `/v1/crm/campaigns/${campaign.id}/${action}`, headers }),
          `${action}_while_claim_committed`,
        );
        mutationStatus = response.statusCode;
      });
      try {
        const launch = await withDeadline(
          app.inject({ method: 'POST', url: `/v1/crm/campaigns/${campaign.id}/launch`, headers, payload: {} }),
          `launch_racing_${action}`,
        );
        expect(launch.statusCode).toBe(200);
      } finally {
        setCampaignProviderBoundaryTestHookForTests(null);
      }
      expect(mutationStatus).toBe(200);
      expect((await fixtureDb.campaign.findUniqueOrThrow({ where: { id: campaign.id } })).status)
        .toBe(action === 'pause' ? 'PAUSED' : 'CANCELLED');
      expect(await fixtureDb.campaignProviderIntent.count({ where: {
        tenantId, campaignDelivery: { campaignId: campaign.id },
      } })).toBe(1);
    },
  );

  it.each(['pause', 'cancel'] as const)(
    'releases the destination→claim→%s wait chain without 40P01, 55P03, or the bounded lock timeout',
    async action => {
      const campaign = await createCampaign(`Wait chain ${action}`);
      expect((await app.inject({ method: 'POST', url: `/v1/crm/campaigns/${campaign.id}/approve`, headers })).statusCode).toBe(200);
      const patient = await fixtureDb.patient.findFirstOrThrow({ where: { tenantId, phone: '+15550123456' } });
      const destinationKey = campaignDestinationFenceKey(
        tenantId, 'sms', campaignDestinationHash(patient.phone!, 'sms'),
      );
      let releaseDestination!: () => void;
      let destinationHeld!: () => void;
      const releasePromise = new Promise<void>(resolve => { releaseDestination = resolve; });
      const heldPromise = new Promise<void>(resolve => { destinationHeld = resolve; });
      const blocker = fixtureDb.$transaction(async tx => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${destinationKey}, 0))`;
        destinationHeld();
        await releasePromise;
      });
      await heldPromise;

      let boundaryReached!: () => void;
      const boundaryPromise = new Promise<void>(resolve => { boundaryReached = resolve; });
      setMarketingIntentBoundaryTestHookForTests(async () => {
        setMarketingIntentBoundaryTestHookForTests(null);
        boundaryReached();
      });
      const launchPromise = app.inject({
        method: 'POST', url: `/v1/crm/campaigns/${campaign.id}/launch`, headers, payload: {},
      });
      try {
        await boundaryPromise;
        await waitForAdvisoryLockHeld(`crm-campaign:${campaign.id}`);
        const mutationPromise = app.inject({
          method: 'POST', url: `/v1/crm/campaigns/${campaign.id}/${action}`, headers,
        });
        releaseDestination();
        const [launch, mutation] = await withDeadline(
          Promise.all([launchPromise, mutationPromise]), `destination_claim_${action}_wait_chain`,
        );
        expect(launch.statusCode).toBe(200);
        expect(mutation.statusCode).toBe(200);
        expect(`${launch.body}\n${mutation.body}`).not.toMatch(/40P01|55P03|lock timeout/i);
      } finally {
        setMarketingIntentBoundaryTestHookForTests(null);
        releaseDestination();
        await blocker;
      }
      expect(await fixtureDb.campaignProviderIntent.count({ where: {
        tenantId, campaignDelivery: { campaignId: campaign.id },
      } })).toBe(1);
    },
  );

  it.each(['channel', 'destinationHash', 'contentHash', 'patientId', 'leadId', 'idempotencyKey', 'provider', 'status', 'campaignDeliveryId'] as const)(
    'rejects the exact marketing delivery binding when %s mismatches before provider submission',
    async field => {
      const lead = await fixtureDb.lead.create({ data: {
        tenantId, name: `Binding ${field}`, phone: `+1555${randomUUID().replace(/\D/g, '').slice(0, 7).padEnd(7, '0')}`,
        channel: 'SMS', service: 'General', stage: 'NEW', source: 'test',
      } });
      const alternateLead = await fixtureDb.lead.create({ data: {
        tenantId, name: `Alternate ${field}`, phone: '+15550770998',
        channel: 'SMS', service: 'General', stage: 'NEW', source: 'test',
      } });
      const patient = await fixtureDb.patient.findFirstOrThrow({ where: { tenantId } });
      const approvalContent = {
        campaignType: 'inactive_patient_reactivation', audienceType: 'inactive_patients', campaignChannel: 'sms',
        messageSubject: 'Binding', messageTemplate: 'Message from Test Clinic. Binding.\nReply STOP to opt out.',
        scheduledAt: null, quietHours: quietWindowOutsideNow(), contentRevision: 1,
      };
      const campaign = await fixtureDb.campaign.create({ data: {
        tenantId, name: `Binding ${field}`, goal: 'binding', status: 'ACTIVE', channels: [], ...approvalContent,
        requiresApproval: true, approvedByUserId: adminId, approvedAt: new Date(), approvedRevision: 1,
        approvedContentHash: campaignApprovalContentHash(approvalContent),
      } });
      const key = `binding-${field}-${randomUUID()}`;
      const destinationHash = campaignDestinationHash(lead.phone!, 'sms');
      const contentHash = campaignMessageContentHash(
        'marketing_campaign', 'Binding', 'Message from Test Clinic. Binding.\nReply STOP to opt out.',
      );
      const delivery = await fixtureDb.campaignDelivery.create({ data: {
        tenantId, campaignId: campaign.id,
        patientId: field === 'patientId' ? patient.id : null,
        leadId: field === 'patientId' ? null : field === 'leadId' ? alternateLead.id : lead.id,
        channel: field === 'channel' ? 'email' : 'sms',
        destinationHash: field === 'destinationHash' ? 'f'.repeat(64) : destinationHash,
        contentHash: field === 'contentHash' ? 'e'.repeat(64) : contentHash,
        idempotencyKey: field === 'idempotencyKey' ? `other-${key}` : key,
        provider: field === 'provider' ? 'other-provider' : 'twilio',
        status: field === 'status' ? 'sent' : 'pending',
      } });
      let providerBoundaryCalls = 0;
      setCampaignProviderBoundaryTestHookForTests(async () => { providerBoundaryCalls++; });
      try {
        const result = await runInTenantContext(
          { tenantId, actorId: 'worker:test-binding', actorRole: 'WORKER', source: 'worker' },
          () => sendMessage(
            'sms', lead.phone!, 'Binding', 'Message from Test Clinic. Binding.\nReply STOP to opt out.', key,
            {
              tenantId, purpose: 'marketing_campaign', leadId: lead.id,
              campaignDeliveryId: field === 'campaignDeliveryId' ? randomUUID() : delivery.id,
            },
          ),
        );
        expect(result).toMatchObject({ status: 'failed', failureReason: 'campaign_delivery_binding_invalid' });
      } finally {
        setCampaignProviderBoundaryTestHookForTests(null);
      }
      expect(providerBoundaryCalls).toBe(0);
      expect(await fixtureDb.campaignProviderIntent.count({ where: { tenantId, idempotencyKey: key } })).toBe(0);
    },
  );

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
    expect(campaignIsWithinQuietHours({ start: '02:00', end: '04:00' }, new Date('2026-03-08T07:30:00Z'), 'America/New_York')).toBe(true);
    expect(campaignIsWithinQuietHours({ start: '01:00', end: '02:00' }, new Date('2026-11-01T05:30:00Z'), 'America/New_York')).toBe(true);
    expect(campaignIsWithinQuietHours({ start: '01:00', end: '02:00' }, new Date('2026-11-01T06:30:00Z'), 'America/New_York')).toBe(true);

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

  it('takes each marketing intent clock after more than 500ms of admission latency', async () => {
    const campaign = await createCampaign('Per-intent database clock');
    expect((await app.inject({ method: 'POST', url: `/v1/crm/campaigns/${campaign.id}/approve`, headers })).statusCode).toBe(200);
    const boundaryStartedAt = Date.now();
    setMarketingIntentBoundaryTestHookForTests(async () => {
      setMarketingIntentBoundaryTestHookForTests(null);
      await new Promise(resolve => setTimeout(resolve, 550));
    });
    const launched = await app.inject({ method: 'POST', url: `/v1/crm/campaigns/${campaign.id}/launch`, headers, payload: {} });
    setMarketingIntentBoundaryTestHookForTests(null);
    expect(launched.statusCode).toBe(200);
    expect(launched.json().provider.mode).toBe('mock_dev');
    const intent = await fixtureDb.campaignProviderIntent.findFirstOrThrow({ where: {
      tenantId, campaignDelivery: { campaignId: campaign.id },
    }, orderBy: { claimedAt: 'desc' } });
    expect(intent.claimedAt.getTime() - boundaryStartedAt).toBeGreaterThanOrEqual(500);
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
      policyVersion: 'purpose-test-v1', disclosureTextHash: '7'.repeat(64), evidenceReference: `record:${lead.id}`,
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
      policyVersion: 'sms-marketing-v1', disclosureTextHash: 'd'.repeat(64), evidenceReference: `consent:${lead.id}`,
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
        authorizationAudit: {
          actorUserId: adminId, action: 'crm.lead.send_requested', resource: 'patient', resourceId: legacyPatient.id,
          metadata: { test: true },
        },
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
      policyVersion: 'sms-marketing-v1', disclosureTextHash: 'e'.repeat(64), evidenceReference: `consent:${lead.id}`,
      captureMethod: 'written', evidenceSource: 'patient_written', jurisdiction: 'US-NY',
    } })).statusCode).toBe(201);
    const before = await fixtureDb.campaignProviderIntent.count({ where: { tenantId } });
    await withRejectedAudit('crm.lead.send_requested', async () => {
      const response = await app.inject({
        method: 'POST', url: `/v1/crm/leads/${lead.id}/send`, headers: { ...headers, 'idempotency-key': randomUUID() },
        payload: { cta: 'send_follow_up', channel: 'sms' },
      });
      expect(response.statusCode).toBe(500);
    });
    expect(await fixtureDb.campaignProviderIntent.count({ where: { tenantId } })).toBe(before);
  });

  it.each(['claim_committed', 'before_provider', 'provider_returned_before_intent_result'] as const)(
    'quarantines a stale %s crash boundary without automatic provider resend',
    async stage => {
      const lead = await fixtureDb.lead.create({ data: {
        tenantId, name: `Crash ${stage}`, phone: `+1555${String(Math.floor(Math.random() * 10_000_000)).padStart(7, '0')}`,
        channel: 'SMS', service: 'General', stage: 'NEW', source: 'test',
      } });
      await fixtureDb.campaignConsentEvidenceEvent.create({ data: {
        tenantId, leadId: lead.id, channel: 'sms', purpose: 'MARKETING', granted: true,
        policyVersion: 'crash-v1', disclosureTextHash: '6'.repeat(64), evidenceReference: `record:${lead.id}`,
        captureMethod: 'written', source: 'patient_written', jurisdiction: 'US-NY', actorUserId: adminId,
      } });
      await fixtureDb.communicationConsent.create({ data: {
        tenantId, leadId: lead.id, channel: 'sms', status: 'opted_in', source: 'patient_written',
      } });
      const key = `crash-${stage}-${randomUUID()}`;
      setCampaignProviderBoundaryTestHookForTests(async current => {
        if (current === stage) throw new Error(`synthetic_${stage}`);
      });
      await expect(marketingSend(lead.id, lead.phone!, key)).rejects.toThrow(`synthetic_${stage}`);
      setCampaignProviderBoundaryTestHookForTests(null);
      const claimed = await fixtureDb.campaignProviderIntent.findUniqueOrThrow({ where: {
        tenantId_idempotencyKey: { tenantId, idempotencyKey: key },
      } });
      expect(claimed).toMatchObject({ state: 'CLAIMED', providerMessageId: null });
      expect(await reconcileCampaignProviderIntents(tenantId, new Date(Date.now() + 10 * 60_000))).toMatchObject({ quarantined: 1 });
      let providerBoundaryCalls = 0;
      setCampaignProviderBoundaryTestHookForTests(async () => { providerBoundaryCalls++; });
      const retry = await marketingSend(lead.id, lead.phone!, key);
      setCampaignProviderBoundaryTestHookForTests(null);
      expect(retry).toMatchObject({ status: 'pending', failureReason: 'provider_submission_outcome_unknown_manual_review' });
      expect(providerBoundaryCalls).toBe(0);
    },
  );

  it('replays a crash after the durable intent result without resubmitting to the provider', async () => {
    const lead = await fixtureDb.lead.create({ data: {
      tenantId, name: 'Post-result crash', phone: '+15550770019', channel: 'SMS', service: 'General', stage: 'NEW', source: 'test',
    } });
    await fixtureDb.campaignConsentEvidenceEvent.create({ data: {
      tenantId, leadId: lead.id, channel: 'sms', purpose: 'MARKETING', granted: true,
      policyVersion: 'crash-v1', disclosureTextHash: '5'.repeat(64), evidenceReference: `record:${lead.id}`,
      captureMethod: 'written', source: 'patient_written', jurisdiction: 'US-NY', actorUserId: adminId,
    } });
    await fixtureDb.communicationConsent.create({ data: {
      tenantId, leadId: lead.id, channel: 'sms', status: 'opted_in', source: 'patient_written',
    } });
    const key = `post-result-${randomUUID()}`;
    setCampaignProviderBoundaryTestHookForTests(async current => {
      if (current === 'intent_result_committed') throw new Error('synthetic_post_result_crash');
    });
    await expect(marketingSend(lead.id, lead.phone!, key)).rejects.toThrow('synthetic_post_result_crash');
    setCampaignProviderBoundaryTestHookForTests(null);
    expect((await fixtureDb.campaignProviderIntent.findUniqueOrThrow({ where: {
      tenantId_idempotencyKey: { tenantId, idempotencyKey: key },
    } })).state).toBe('SUBMITTED');
    let providerBoundaryCalls = 0;
    setCampaignProviderBoundaryTestHookForTests(async () => { providerBoundaryCalls++; });
    expect(await marketingSend(lead.id, lead.phone!, key)).toMatchObject({ status: 'sent', mode: 'mock_dev' });
    setCampaignProviderBoundaryTestHookForTests(null);
    expect(providerBoundaryCalls).toBe(0);
  });

  it('repairs the distinct SUBMITTED-before-delivery-update crash and never resubmits the provider request', async () => {
    const campaign = await createCampaign('Submitted delivery repair');
    expect((await app.inject({ method: 'POST', url: `/v1/crm/campaigns/${campaign.id}/approve`, headers })).statusCode).toBe(200);
    setCampaignProviderBoundaryTestHookForTests(async stage => {
      if (stage === 'intent_result_committed') throw new Error('synthetic_submitted_before_delivery_update');
    });
    try {
      const interrupted = await app.inject({
        method: 'POST', url: `/v1/crm/campaigns/${campaign.id}/launch`, headers, payload: {},
      });
      expect(interrupted.statusCode).toBe(500);
    } finally {
      setCampaignProviderBoundaryTestHookForTests(null);
    }
    const intent = await fixtureDb.campaignProviderIntent.findFirstOrThrow({ where: {
      tenantId, campaignDelivery: { campaignId: campaign.id },
    } });
    const beforeRepair = await fixtureDb.campaignDelivery.findUniqueOrThrow({ where: { id: intent.campaignDeliveryId! } });
    expect(intent).toMatchObject({ state: 'SUBMITTED', resultStatus: 'sent' });
    expect(intent.providerMessageId).toMatch(/^mock_/);
    expect(beforeRepair).toMatchObject({ status: 'pending', providerMessageId: null, sentAt: null });

    expect(await reconcileCampaignProviderIntents(tenantId)).toEqual({ repaired: 1, quarantined: 0 });
    const repaired = await fixtureDb.campaignDelivery.findUniqueOrThrow({ where: { id: beforeRepair.id } });
    expect(repaired).toMatchObject({ status: 'sent', providerMessageId: intent.providerMessageId });
    expect(repaired.sentAt).toBeInstanceOf(Date);
    expect(await fixtureDb.auditEvent.count({ where: {
      tenantId, resourceId: repaired.id, action: 'campaign.delivery.repaired_from_provider_intent',
    } })).toBe(1);

    let providerBoundaryCalls = 0;
    setCampaignProviderBoundaryTestHookForTests(async () => { providerBoundaryCalls++; });
    try {
      const replay = await runInTenantContext(
        { tenantId, actorId: 'worker:test-delivery-repair', actorRole: 'WORKER', source: 'worker' },
        () => dispatchCampaign(tenantId, campaign.id),
      );
      expect(replay.sent).toBeGreaterThanOrEqual(1);
    } finally {
      setCampaignProviderBoundaryTestHookForTests(null);
    }
    expect(providerBoundaryCalls).toBe(0);
    expect(await fixtureDb.campaignProviderIntent.count({ where: { id: intent.id } })).toBe(1);
  });

  it('ACTIVE recovery skips a prior submission, quarantines CLAIMED ambiguity, and resumes only never-claimed work', async () => {
    const recoveryTenantId = randomUUID();
    try {
      await fixtureDb.tenant.create({ data: {
        id: recoveryTenantId, name: 'CRM recovery isolation', slug: `crm-recovery-${recoveryTenantId.slice(0, 8)}`,
      } });
      const branch = await fixtureDb.branch.create({ data: {
        tenantId: recoveryTenantId, name: 'Main', location: 'Synthetic', timezone: 'America/New_York',
      } });
      const recoveryAdmin = await fixtureDb.user.create({ data: {
        tenantId: recoveryTenantId, email: `recovery-${recoveryTenantId}@test.invalid`, displayName: 'Recovery', role: 'ADMIN',
      } });
      const patients = [];
      for (let index = 0; index < 3; index++) {
        const patient = await fixtureDb.patient.create({ data: {
          tenantId: recoveryTenantId, branchId: branch.id, firstName: `Recovery${index}`, lastName: 'Patient',
          phone: `+15550880${String(index).padStart(3, '0')}`, lifecycleStage: 'AT_RISK',
          lastVisitAt: new Date('2020-01-01T00:00:00Z'),
        } });
        patients.push(patient);
        await fixtureDb.campaignConsentEvidenceEvent.create({ data: {
          tenantId: recoveryTenantId, patientId: patient.id, channel: 'sms', purpose: 'MARKETING', granted: true,
          policyVersion: 'recovery-v1', disclosureTextHash: '4'.repeat(64), evidenceReference: `record:${patient.id}`,
          captureMethod: 'written', source: 'patient_written', jurisdiction: 'US-NY', actorUserId: recoveryAdmin.id,
        } });
        await fixtureDb.communicationConsent.create({ data: {
          tenantId: recoveryTenantId, patientId: patient.id, channel: 'sms', status: 'opted_in', source: 'patient_written',
        } });
      }
      const approvalContent = {
        campaignType: 'inactive_patient_reactivation', audienceType: 'inactive_patients', campaignChannel: 'sms',
        messageSubject: null, messageTemplate: 'Message from {{clinicName}}. Recovery {{firstName}}.\nReply STOP to opt out.',
        scheduledAt: null, quietHours: quietWindowOutsideNow(), contentRevision: 1,
      };
      const campaign = await fixtureDb.campaign.create({ data: {
        tenantId: recoveryTenantId, name: 'Three phase recovery', goal: 'recovery', status: 'ACTIVE', channels: [],
        ...approvalContent, requiresApproval: true, approvedByUserId: recoveryAdmin.id, approvedAt: new Date(),
        approvedRevision: 1, approvedContentHash: campaignApprovalContentHash(approvalContent),
      } });

      let initialClaims = 0;
      setCampaignProviderBoundaryTestHookForTests(async stage => {
        if (stage === 'claim_committed' && ++initialClaims === 2) throw new Error('synthetic_second_recipient_claim_crash');
      });
      try {
        await expect(runInTenantContext(
          { tenantId: recoveryTenantId, actorId: 'worker:test-active-recovery', actorRole: 'WORKER', source: 'worker' },
          () => dispatchCampaign(recoveryTenantId, campaign.id),
        )).rejects.toThrow('synthetic_second_recipient_claim_crash');
      } finally {
        setCampaignProviderBoundaryTestHookForTests(null);
      }
      expect(initialClaims).toBe(2);
      const before = await fixtureDb.campaignProviderIntent.findMany({
        where: { tenantId: recoveryTenantId }, orderBy: { claimedAt: 'asc' },
      });
      expect(before.map(intent => intent.state).sort()).toEqual(['CLAIMED', 'SUBMITTED']);
      const prior = before.find(intent => intent.state === 'SUBMITTED')!;
      const ambiguous = before.find(intent => intent.state === 'CLAIMED')!;
      const priorProviderMessageId = prior.providerMessageId;

      let recoveryClaims = 0;
      setCampaignProviderBoundaryTestHookForTests(async stage => {
        if (stage === 'claim_committed') recoveryClaims++;
      });
      const future = new Date(Date.now() + 10 * 60_000);
      try {
        const recovered = await runScheduledCampaigns(future, recoveryTenantId);
        expect(recovered.dispatched).toBe(1);
      } finally {
        setCampaignProviderBoundaryTestHookForTests(null);
      }
      expect(recoveryClaims).toBe(1);
      const after = await fixtureDb.campaignProviderIntent.findMany({ where: { tenantId: recoveryTenantId } });
      expect(after).toHaveLength(3);
      expect(after.find(intent => intent.id === prior.id)).toMatchObject({
        state: 'SUBMITTED', providerMessageId: priorProviderMessageId,
      });
      expect(after.find(intent => intent.id === ambiguous.id)).toMatchObject({
        state: 'PENDING_PROVIDER', failureReason: 'provider_submission_outcome_unknown_manual_review',
      });
      expect(after.filter(intent => intent.state === 'SUBMITTED')).toHaveLength(2);
      expect(await fixtureDb.auditEvent.count({ where: {
        tenantId: recoveryTenantId, resourceId: ambiguous.id,
        action: 'campaign.provider_intent.manual_review_required',
      } })).toBe(1);

      let secondRecoveryClaims = 0;
      setCampaignProviderBoundaryTestHookForTests(async stage => {
        if (stage === 'claim_committed') secondRecoveryClaims++;
      });
      try {
        await runScheduledCampaigns(new Date(future.getTime() + 60_000), recoveryTenantId);
      } finally {
        setCampaignProviderBoundaryTestHookForTests(null);
      }
      expect(secondRecoveryClaims).toBe(0);
      expect(await fixtureDb.campaignProviderIntent.count({ where: { tenantId: recoveryTenantId } })).toBe(3);
    } finally {
      setCampaignProviderBoundaryTestHookForTests(null);
      await fixtureDb.tenant.delete({ where: { id: recoveryTenantId } }).catch(() => {});
    }
  });
});
