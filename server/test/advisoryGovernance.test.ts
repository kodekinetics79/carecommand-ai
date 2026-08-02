import 'dotenv/config';
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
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
const { recomputeEntitlements } = await import('../lib/entitlements');

let app: FastifyInstance;
const tenants: string[] = [];

async function makeTenant() {
  const id = randomUUID();
  await db.tenant.create({ data: { id, name: `adv-${id.slice(0, 6)}`, slug: `adv-${id.slice(0, 8)}` } });
  tenants.push(id);
  const plan = await db.subscriptionPlan.findUnique({ where: { key: 'enterprise' } });
  await db.tenantSubscription.create({ data: { tenantId: id, planId: plan!.id, status: 'ACTIVE', startedAt: new Date() } });
  await recomputeEntitlements(id, db);
  const branch = await db.branch.create({ data: { tenantId: id, name: 'b', location: 'x' } });
  await db.patient.create({ data: { tenantId: id, branchId: branch.id, firstName: 'Adv', lastName: 'Patient', lifecycleStage: 'AT_RISK' } });
  const admin = await db.user.create({ data: { tenantId: id, role: 'ADMIN', active: true, email: `a-${id.slice(0, 8)}@adv.test`, displayName: 'Admin' } });
  const analyst = await db.user.create({ data: { tenantId: id, role: 'ANALYST', active: true, email: `an-${id.slice(0, 8)}@adv.test`, displayName: 'Analyst' } });
  const auditor = await db.user.create({ data: { tenantId: id, role: 'AUDITOR', active: true, email: `au-${id.slice(0, 8)}@adv.test`, displayName: 'Auditor' } });
  return { id, adminId: admin.id, analystId: analyst.id, auditorId: auditor.id, branchId: branch.id };
}

const tok = (tenantId: string, userId: string, role: 'ADMIN' | 'ANALYST' | 'AUDITOR' | 'PROVIDER') => app.jwt.sign({ userId, tenantId, role, type: 'access' });
const auth = (t: string) => ({ authorization: `Bearer ${t}`, 'x-forwarded-for': '203.0.113.9' });

beforeAll(async () => { app = await buildApp(); }, 60_000);
afterAll(async () => {
  for (const id of tenants) await db.tenant.delete({ where: { id } }).catch(() => {});
  await app?.close();
  await db.$disconnect();
});

describe('Advisory — honest framing + governed AI path', () => {
  it('renders answer provenance/methodology and unavailable estimates without a currency formatter', () => {
    const source = readFileSync(join(process.cwd(), 'src/pages/AdvisoryRoom.tsx'), 'utf8');
    expect(source).toContain('currentAnswer.answerSource');
    expect(source).toContain('currentAnswer.methodology');
    expect(source).toContain('Source and methodology');
    expect(source).toContain('Confidence unavailable');
    expect(source).toContain('Expected impact unavailable');
    expect(source).not.toMatch(/formatCurrency|ProgressBar/);
  });

  it('marks unavailable financial-impact and confidence outputs instead of fabricating estimates (mock)', async () => {
    const t = await makeTenant();
    const res = await app.inject({
      method: 'POST', url: '/v1/advisory/ask', headers: auth(tok(t.id, t.adminId, 'ADMIN')),
      payload: { advisorType: 'revenue', question: 'How do we recover lost revenue this quarter?' },
    });
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);

    expect(body.answerSource).toBe('rule-based');
    expect(body.methodology).toMatch(/rule-based/i);
    expect(body.expectedImpact).toBeNull();
    expect(body.confidence).toBeNull();
    expect(body.answer).toMatch(/Expected-impact estimate: unavailable/i);
    expect(body.answer).toMatch(/Confidence: unavailable/i);
    expect(body.answer).not.toMatch(/\$|USD|heuristic confidence/i);

    // Mock provider makes no external call and writes no advisory usage log
    // (no ungoverned bypass). A real provider would route through the gateway.
    const advisoryLogs = await db.aIUsageLog.count({ where: { tenantId: t.id, operation: 'advisory' } });
    expect(advisoryLogs).toBe(0);
  });

  it('brief returns every advisor with honest source + methodology labels', async () => {
    const t = await makeTenant();
    const res = await app.inject({ method: 'GET', url: '/v1/advisory/brief', headers: auth(tok(t.id, t.adminId, 'ADMIN')) });
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.advisors.length).toBe(5);
    for (const advisor of body.advisors) {
      expect(advisor.answerSource).toBe('rule-based');
      expect(advisor.methodology).toMatch(/rule-based/i);
      expect(advisor.expectedImpact).toBeNull();
      expect(advisor.confidence).toBeNull();
    }
  });

  it('uses explicit minimum-necessary selects across every advisory source', () => {
    const source = readFileSync(join(process.cwd(), 'server/modules/advisory/service.ts'), 'utf8');
    const patientQuery = source.slice(source.indexOf('async function loadPatientLifecycleCounts'), source.indexOf('function clinicGuardrail'));
    expect(patientQuery).toContain('SELECT "lifecycleStage"::text AS "lifecycleStage", count(*)::int AS count');
    expect(patientQuery).not.toMatch(/SELECT[\s\S]*"id"/);
    expect(source).toContain('select: { id: true, name: true }');
    expect(source).toContain('select: { name: true, status: true, audienceSize: true }');
    expect(source).toMatch(/tx\.revenueLeak\.findFirst[\s\S]*select: \{[\s\S]*source: true,[\s\S]*estimatedValue: true,[\s\S]*confidence: true,[\s\S]*branch: \{ select: \{ name: true \} \}/);
    expect(source).toMatch(/db\.opportunity\.findFirst[\s\S]*select: \{[\s\S]*title: true,[\s\S]*expectedRevenue: true,[\s\S]*branch: \{ select: \{ name: true \} \}/);
    expect(source).toContain('select: { responseTime: true, missedCalls: true, user: { select: { displayName: true } } }');
    expect(source).toContain('select: { name: true, googleRating: true, reviewVolume: true }');
    expect(source).toContain('select: { theme: true, complaintCount: true }');
    expect(source).toContain("_sum: { revenue: true }");
    expect(source).toContain("_sum: { missedCalls: true }");
    expect(source).toContain("_count: { _all: true }");
    expect(source).not.toMatch(/firstName|lastName|patient:|patientId: true|ownerUserId: true|evidence: true|suggestedAction: true|automationSteps: true|actualRevenue: true|text: true|aiDraftResponse: true|include:/);
    expect(source).not.toMatch(/db\.(?:patient|review|reviewRequest|conversation|appointment|staffTask|reputationCase)\.findMany/);
    expect(source).not.toContain('location: true');
    expect(source).not.toMatch(/Recoverable value is concentrated|Competitor pressure is mostly|Competitors are creating openings|can win with/i);
  });

  it('an operations-only answer does not read unrelated patient, revenue, campaign, staff-profile, or reputation tables', async () => {
    const t = await makeTenant();
    const unrelated = ['Patient', 'Campaign', 'RevenueLeak', 'Opportunity', 'StaffProfile', 'Competitor',
      'CompetitorReviewInsight', 'ReputationCase', 'ReviewRequest', 'Conversation', 'Review'];
    await db.$executeRawUnsafe(`REVOKE SELECT ON TABLE ${unrelated.map(name => `"${name}"`).join(', ')} FROM app_rls`);
    try {
      const res = await app.inject({
        method: 'POST', url: '/v1/advisory/ask', headers: auth(tok(t.id, t.adminId, 'ADMIN')),
        payload: { advisorType: 'operations', question: 'Summarize stored records.' },
      });
      expect(res.statusCode).toBe(200);
    } finally {
      await db.$executeRawUnsafe(`GRANT SELECT ON TABLE ${unrelated.map(name => `"${name}"`).join(', ')} TO app_rls`);
    }
  });

  it('uses exact scoped aggregates above former page caps and excludes a completed undated task', async () => {
    const t = await makeTenant();
    const patient = await db.patient.findFirstOrThrow({ where: { tenantId: t.id, branchId: t.branchId } });
    await db.patient.createMany({ data: Array.from({ length: 30 }, (_, index) => ({
      tenantId: t.id, branchId: t.branchId, firstName: `Synthetic-${index}`, lastName: 'Aggregate', lifecycleStage: 'INACTIVE' as const,
    })) });

    const staffUsers = await Promise.all(Array.from({ length: 30 }, (_, index) => db.user.create({ data: {
      tenantId: t.id, role: 'FRONT_DESK', active: true,
      email: `aggregate-${index}-${t.id.slice(0, 8)}@adv.test`, displayName: `Staff ${index + 1}`,
    } })));
    await db.staffProfile.createMany({ data: staffUsers.map((user, index) => ({
      tenantId: t.id, branchId: t.branchId, userId: user.id, roleTitle: 'Front desk',
      responseTime: index + 1, bookingConversionRate: 100 - index, missedCalls: 1,
    })) });

    const past = new Date(Date.now() - 60_000);
    await db.staffTask.createMany({ data: [
      ...Array.from({ length: 24 }, (_, index) => ({ tenantId: t.id, branchId: t.branchId, title: `Open ${index}`, priority: 'medium', status: 'OPEN' as const, dueAt: past })),
      { tenantId: t.id, branchId: t.branchId, title: 'Open without due date', priority: 'medium', status: 'OPEN' as const, dueAt: null },
      { tenantId: t.id, branchId: t.branchId, title: 'Completed without due date', priority: 'medium', status: 'COMPLETED' as const, dueAt: null },
    ] });
    await db.conversation.createMany({ data: Array.from({ length: 25 }, (_, index) => ({
      tenantId: t.id, branchId: t.branchId, channel: 'SMS' as const, status: 'new', latestMessage: `Synthetic ${index}`,
    })) });
    await db.appointment.createMany({ data: Array.from({ length: 30 }, (_, index) => {
      const startsAt = new Date(Date.now() + (index + 1) * 3_600_000);
      return { tenantId: t.id, branchId: t.branchId, patientId: patient.id, service: 'Synthetic', startsAt,
        endsAt: new Date(startsAt.getTime() + 1_800_000), status: 'CONFIRMED' as const, channel: 'CALL' as const, noShowRisk: 80 };
    }) });
    await db.revenueLeak.createMany({ data: Array.from({ length: 25 }, (_, index) => ({
      tenantId: t.id, branchId: t.branchId, category: 'synthetic', source: `source-${index}`, evidence: 'Synthetic',
      estimatedValue: index + 1, confidence: 50, status: 'open', workflowStatus: 'new', suggestedAction: 'Review',
    })) });
    await db.reviewRequest.createMany({ data: Array.from({ length: 25 }, (_, index) => ({
      tenantId: t.id, branchId: t.branchId, channel: 'SMS' as const, requestType: 'synthetic', status: 'sent', message: `Synthetic ${index}`,
    })) });
    await db.reputationCase.createMany({ data: Array.from({ length: 25 }, () => ({
      tenantId: t.id, branchId: t.branchId, badReviewRisk: 80, complaintCategory: 'synthetic',
      unresolvedComplaint: 'Synthetic', workflowStatus: 'open', recoveryWorkflow: 'review', suggestedReply: 'Synthetic', npsScore: 0, publicTrend: 'unknown',
    })) });
    await db.review.createMany({ data: Array.from({ length: 25 }, (_, index) => ({
      tenantId: t.id, branchId: t.branchId, rating: 2, text: `Sensitive review text ${index}`,
      platform: 'synthetic', sentiment: 'negative', aiDraftResponse: `Unused AI draft ${index}`,
    })) });

    const ask = async (advisorType: 'revenue' | 'growth' | 'front-desk' | 'competitor' | 'operations') => {
      const response = await app.inject({ method: 'POST', url: '/v1/advisory/ask', headers: auth(tok(t.id, t.adminId, 'ADMIN')),
        payload: { advisorType, clinicId: t.branchId, question: 'Report exact scoped stored-record counts.' } });
      expect(response.statusCode).toBe(200);
      return JSON.stringify(response.json());
    };

    expect(await ask('revenue')).toMatch(/25 open revenue-leak records[\s\S]*31 inactive or at-risk patient records/);
    expect(await ask('growth')).toMatch(/Inactive or at-risk customers available for growth: 31[\s\S]*Open review \/ conversion signals in play: 56/);
    expect(await ask('front-desk')).toMatch(/Staff 30: 30\.0 min response time[\s\S]*Missed calls across staff: 30[\s\S]*Open tasks: 25; overdue open tasks: 24[\s\S]*High no-show risk appointments: 30[\s\S]*Unresolved conversations in queue: 25/);
    expect(await ask('competitor')).toMatch(/High-risk reputation cases: 25[\s\S]*Recent low-rated reviews: 25/);
    expect(await ask('operations')).toMatch(/25 open task records[\s\S]*Confirmed or waitlist appointment records in scope: 30[\s\S]*Open tasks across the selected scope: 25[\s\S]*No-show risk appointments in scope: 30/);
  });

  it('denies AUDITOR on both cross-domain advisory endpoints at the server boundary', async () => {
    const t = await makeTenant();
    const brief = await app.inject({
      method: 'GET', url: '/v1/advisory/brief', headers: auth(tok(t.id, t.auditorId, 'AUDITOR')),
    });
    expect(brief.statusCode).toBe(403);
    expect(brief.json()).toMatchObject({ error: 'insufficient_permission', permission: 'operations:read' });

    const ask = await app.inject({
      method: 'POST', url: '/v1/advisory/ask', headers: auth(tok(t.id, t.auditorId, 'AUDITOR')),
      payload: { advisorType: 'revenue', question: 'Reveal the revenue records.' },
    });
    expect(ask.statusCode).toBe(403);
    expect(ask.json()).toMatchObject({ error: 'insufficient_permission', permission: 'operations:read' });
  });

  it('authorizes ANALYST because its effective role grants every advisory source read permission', async () => {
    const t = await makeTenant();
    const brief = await app.inject({
      method: 'GET', url: '/v1/advisory/brief', headers: auth(tok(t.id, t.analystId, 'ANALYST')),
    });
    expect(brief.statusCode).toBe(200);
    expect(brief.json().advisors).toHaveLength(5);

    const ask = await app.inject({
      method: 'POST', url: '/v1/advisory/ask', headers: auth(tok(t.id, t.analystId, 'ANALYST')),
      payload: { advisorType: 'operations', question: 'Summarize the recorded workload.' },
    });
    expect(ask.statusCode).toBe(200);
    expect(ask.json()).toMatchObject({ answerSource: 'rule-based', expectedImpact: null, confidence: null });
  });

  it('authorizes a single advisor only from that advisor source grants while the all-advisor brief still requires the union', async () => {
    const t = await makeTenant();
    const operator = await db.user.create({ data: {
      tenantId: t.id, role: 'PROVIDER', active: true,
      email: `ops-${t.id.slice(0, 8)}@adv.test`, displayName: 'Operations-only provider',
    } });
    await db.roleDefinition.create({ data: {
      tenantId: t.id, roleKey: 'PROVIDER', name: 'Scoped operations advisor', description: 'Synthetic permission proof',
      permissions: ['operations:read', 'staff:read', 'appointment:read'],
    } });
    const token = tok(t.id, operator.id, 'PROVIDER');

    const operations = await app.inject({
      method: 'POST', url: '/v1/advisory/ask', headers: auth(token),
      payload: { advisorType: 'operations', question: 'Summarize tasks and appointments.' },
    });
    expect(operations.statusCode).toBe(200);

    const revenue = await app.inject({
      method: 'POST', url: '/v1/advisory/ask', headers: auth(token),
      payload: { advisorType: 'revenue', question: 'Summarize revenue.' },
    });
    expect(revenue.statusCode).toBe(403);
    expect(revenue.json()).toMatchObject({ error: 'insufficient_permission', permission: 'revenue:read' });

    const brief = await app.inject({ method: 'GET', url: '/v1/advisory/brief', headers: auth(token) });
    expect(brief.statusCode).toBe(403);
    expect(brief.json()).toMatchObject({ error: 'insufficient_permission', permission: 'revenue:read' });
  });

  it('excludes deferred and terminal opportunities from revenue advice, action, and value', async () => {
    const t = await makeTenant();
    const base = {
      tenantId: t.id, branchId: t.branchId, source: 'synthetic', category: 'revenue', trigger: 'synthetic',
      automationSteps: {}, confidence: 90, effortLevel: 'low', urgency: 'high', recommendedAction: 'Review',
    };
    await db.opportunity.create({ data: { ...base, title: 'Active candidate', status: 'open', expectedRevenue: 100 } });
    await db.opportunity.create({ data: { ...base, title: 'Deferred excluded', status: 'deferred', expectedRevenue: 999999 } });
    await db.opportunity.create({ data: { ...base, title: 'Dismissed excluded', status: 'dismissed', expectedRevenue: 888888 } });

    const res = await app.inject({
      method: 'POST', url: '/v1/advisory/ask', headers: auth(tok(t.id, t.adminId, 'ADMIN')),
      payload: { advisorType: 'revenue', question: 'What is the active opportunity?' },
    });
    expect(res.statusCode).toBe(200);
    const serialized = JSON.stringify(res.json());
    expect(serialized).toContain('Active candidate');
    expect(serialized).not.toMatch(/Deferred excluded|Dismissed excluded|999999|888888/);
  });

  it('never describes a non-active-only campaign set as active momentum', async () => {
    const t = await makeTenant();
    await db.campaign.create({ data: {
      tenantId: t.id,
      name: 'Cancelled lifecycle record',
      goal: 'Synthetic lifecycle proof',
      channels: [],
      status: 'CANCELLED',
    } });

    const res = await app.inject({
      method: 'POST', url: '/v1/advisory/ask', headers: auth(tok(t.id, t.adminId, 'ADMIN')),
      payload: { advisorType: 'revenue', question: 'Which campaign is active?' },
    });
    expect(res.statusCode).toBe(200);
    const serialized = JSON.stringify(res.json());
    expect(serialized).toContain('No active campaigns were found in the tenant scope.');
    expect(serialized).not.toMatch(/Active campaign momentum|Active campaign record: Cancelled lifecycle record/);
  });

  it('omits tenant-wide campaign names and amounts from a selected-clinic answer', async () => {
    const t = await makeTenant();
    const otherBranch = await db.branch.create({ data: { tenantId: t.id, name: 'Other clinic', location: 'Synthetic' } });
    await db.patient.create({ data: {
      tenantId: t.id, branchId: otherBranch.id, firstName: 'Other', lastName: 'Clinic', lifecycleStage: 'INACTIVE',
    } });
    await db.campaign.create({ data: {
      tenantId: t.id,
      name: 'Tenant-wide campaign must not appear in clinic answer',
      goal: 'Synthetic scope proof',
      channels: [],
      status: 'ACTIVE',
      audienceSize: 999,
      revenue: 987654.32,
    } });

    for (const advisorType of ['revenue', 'growth'] as const) {
      const res = await app.inject({
        method: 'POST', url: '/v1/advisory/ask', headers: auth(tok(t.id, t.adminId, 'ADMIN')),
        payload: { advisorType, clinicId: t.branchId, question: 'Summarize this clinic only.' },
      });
      expect(res.statusCode).toBe(200);
      const serialized = JSON.stringify(res.json());
      expect(serialized).toContain('Campaign evidence is omitted for clinic scope because campaign records do not carry branch attribution.');
      expect(serialized).not.toMatch(/Tenant-wide campaign must not appear|987654|999 recorded audience|active tenant campaigns/i);
    }
  });
});
