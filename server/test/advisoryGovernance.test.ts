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

  it('uses minimum-necessary conversation and appointment fields for the joined summary', () => {
    const source = readFileSync(join(process.cwd(), 'server/modules/advisory/service.ts'), 'utf8');
    const conversationQuery = source.slice(source.indexOf('db.conversation.findMany'), source.indexOf('db.appointment.findMany'));
    const appointmentQuery = source.slice(source.indexOf('db.appointment.findMany'), source.indexOf('db.staffTask.findMany'));
    expect(conversationQuery).toContain('select: { status: true }');
    expect(appointmentQuery).toContain('select: { status: true, noShowRisk: true }');
    expect(`${conversationQuery}\n${appointmentQuery}`).not.toMatch(/firstName|lastName|patient:|branch:/);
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
    expect(serialized).toContain('No active campaigns were found in the selected scope.');
    expect(serialized).not.toMatch(/Active campaign momentum|Active campaign record: Cancelled lifecycle record/);
  });
});
