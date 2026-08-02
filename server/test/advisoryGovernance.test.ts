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

const tok = (tenantId: string, userId: string, role: 'ADMIN' | 'ANALYST' | 'AUDITOR') => app.jwt.sign({ userId, tenantId, role, type: 'access' });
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
    const query = (start: string, end: string) => {
      const startIndex = source.indexOf(start);
      const endIndex = source.indexOf(end, startIndex + start.length);
      expect(startIndex, `missing query start marker: ${start}`).toBeGreaterThanOrEqual(0);
      expect(endIndex, `missing query end marker: ${end}`).toBeGreaterThan(startIndex);
      return source.slice(startIndex, endIndex);
    };
    const branchQuery = query('db.branch.findMany', 'loadPatientLifecycles(request.auth.tenantId');
    const patientQuery = query('async function loadPatientLifecycles', 'function clinicGuardrail');
    const campaignQuery = query('db.campaign.findMany', 'runWithTenantContext');
    const leakQuery = query('tx.revenueLeak.findMany', 'db.opportunity.findMany');
    const opportunityQuery = query('db.opportunity.findMany', 'db.staffProfile.findMany');
    const staffQuery = query('db.staffProfile.findMany', 'db.competitor.findMany');
    const competitorQuery = query('db.competitor.findMany', 'db.competitorReviewInsight.findMany');
    const insightQuery = query('db.competitorReviewInsight.findMany', 'db.reputationCase.findMany');
    const reputationQuery = query('db.reputationCase.findMany', 'db.reviewRequest.findMany');
    const reviewRequestQuery = query('db.reviewRequest.findMany', 'db.conversation.findMany');
    const conversationQuery = source.slice(source.indexOf('db.conversation.findMany'), source.indexOf('db.appointment.findMany'));
    const appointmentQuery = source.slice(source.indexOf('db.appointment.findMany'), source.indexOf('db.staffTask.findMany'));
    const taskQuery = query('db.staffTask.findMany', 'db.review.findMany');
    const reviewQuery = query('db.review.findMany', ']);');

    expect(branchQuery).toContain('select: { id: true, name: true }');
    expect(patientQuery).toContain('SELECT "lifecycleStage"::text AS "lifecycleStage"');
    expect(patientQuery).not.toMatch(/SELECT[\s\S]*"id"/);
    expect(campaignQuery).toContain('select: { name: true, status: true, audienceSize: true, revenue: true }');
    expect(leakQuery).toMatch(/select: \{[\s\S]*status: true,[\s\S]*source: true,[\s\S]*estimatedValue: true,[\s\S]*confidence: true,[\s\S]*branch: \{ select: \{ name: true \} \}/);
    expect(opportunityQuery).toMatch(/select: \{[\s\S]*title: true,[\s\S]*expectedRevenue: true,[\s\S]*branch: \{ select: \{ name: true \} \}/);
    expect(staffQuery).toContain('select: { responseTime: true, missedCalls: true, user: { select: { displayName: true } } }');
    expect(competitorQuery).toContain('select: { name: true, googleRating: true, reviewVolume: true }');
    expect(insightQuery).toContain('select: { theme: true, complaintCount: true }');
    expect(reputationQuery).toContain('select: { badReviewRisk: true }');
    expect(reviewRequestQuery).toContain('select: { status: true }');
    expect(conversationQuery).toContain('select: { status: true }');
    expect(appointmentQuery).toContain('select: { status: true, noShowRisk: true }');
    expect(taskQuery).toContain('select: { branchId: true, status: true, dueAt: true }');
    expect(reviewQuery).toContain('select: { rating: true }');

    const joined = [branchQuery, patientQuery, campaignQuery, leakQuery, opportunityQuery, staffQuery,
      competitorQuery, insightQuery, reputationQuery, reviewRequestQuery, conversationQuery,
      appointmentQuery, taskQuery, reviewQuery].join('\n');
    expect(joined).not.toMatch(/firstName|lastName|patient:|patientId: true|ownerUserId: true|evidence: true|suggestedAction: true|automationSteps: true|actualRevenue: true|text: true|aiDraftResponse: true|include:/);
    expect(branchQuery).not.toContain('location: true');
    expect(staffQuery).not.toContain('branch:');
    expect(competitorQuery).not.toMatch(/branch:|insights:/);
    expect(reputationQuery).not.toContain('branch:');
    expect(reviewRequestQuery).not.toContain('branch:');
    expect(taskQuery).not.toMatch(/branch:|assignedTo:/);
    expect(reviewQuery).not.toContain('branch:');
  });

  it('executes with runtime roles denied access to unused patient and review payload columns', async () => {
    const t = await makeTenant();
    // Column privileges make this a runtime query-shape proof: a full-model
    // SELECT (or the former patient/review payload fields) fails immediately.
    await db.$executeRawUnsafe('REVOKE SELECT ON TABLE "Patient" FROM app_rls');
    await db.$executeRawUnsafe('GRANT SELECT ("tenantId", "deletedAt", "updatedAt", "lifecycleStage") ON TABLE "Patient" TO app_rls');
    await db.$executeRawUnsafe('REVOKE SELECT ON TABLE "Review" FROM app_rls');
    await db.$executeRawUnsafe('GRANT SELECT ("id", "tenantId", "branchId", "createdAt", "rating") ON TABLE "Review" TO app_rls');
    try {
      const res = await app.inject({
        method: 'POST', url: '/v1/advisory/ask', headers: auth(tok(t.id, t.adminId, 'ADMIN')),
        payload: { advisorType: 'operations', question: 'Summarize stored records.' },
      });
      expect(res.statusCode).toBe(200);
    } finally {
      await db.$executeRawUnsafe('GRANT SELECT ON TABLE "Patient" TO app_rls');
      await db.$executeRawUnsafe('GRANT SELECT ON TABLE "Review" TO app_rls');
    }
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
