import 'dotenv/config';
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';

// Harness for the truthful posture engine (server/lib/posture.ts).
//
// The defect this guards against: the Control Plane reported "Control checks
// 100%" and Settings reported "6/6" for a tenant that the Compliance Center
// simultaneously reported at 47% with MFA unenforced and backups unverified.
// Both of the first two were STRUCTURALLY INCAPABLE of returning anything else
// — they counted literals, counted one fact twice, and treated the existence
// of a mock catalogue row as a configured integration.
//
// The single most important assertion in this file is therefore not that the
// score is correct, but that it CAN FAIL and that it MOVES when the underlying
// tenant configuration changes. A score that cannot go down is not a
// measurement, and no other test in the suite was checking for that.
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
const { collectPostureSignals, summarisePosture, getPostureReport } = await import('../lib/posture');

let app: FastifyInstance;
const createdTenantIds: string[] = [];

async function makeTenant() {
  const id = randomUUID();
  await db.tenant.create({ data: { id, name: `pos-${id.slice(0, 6)}`, slug: `pos-${id.slice(0, 8)}` } });
  createdTenantIds.push(id);
  const owner = await db.user.create({
    data: { tenantId: id, role: 'OWNER', active: true, email: `owner-${id.slice(0, 8)}@pos.test`, displayName: 'Owner' },
  });
  return { id, ownerId: owner.id };
}

const tok = (tenantId: string, userId: string) => app.jwt.sign({ userId, tenantId, role: 'OWNER', type: 'access' });
const auth = (t: string) => ({ authorization: `Bearer ${t}`, 'x-forwarded-for': '203.0.113.9' });

beforeAll(async () => {
  app = await buildApp();
}, 60_000);

afterAll(async () => {
  for (const id of createdTenantIds) await db.tenant.delete({ where: { id } }).catch(() => {});
  await app?.close();
  await db.$disconnect();
});

describe('posture signals are measurements, not literals', () => {
  it('a tenant with no security policy and no verified backup does NOT score 100%', async () => {
    const t = await makeTenant();
    const report = await getPostureReport(t.id);
    // This is the assertion the old scorer could never fail.
    expect(report.completeness).not.toBe(100);
    expect(report.auditReady).toBe(false);
    expect(report.blockers.length).toBeGreaterThan(0);
  });

  // Exercised over HTTP because the posture reads run under the request's tenant
  // context; calling the engine directly with no ambient context yields UNKNOWN
  // for every tenant-scoped signal, which is itself the correct fail-honest
  // behaviour but does not exercise the moving parts.
  it('the score MOVES when the tenant actually improves its configuration', async () => {
    const t = await makeTenant();
    const headers = auth(tok(t.id, t.ownerId));
    const read = async () => {
      const res = await app.inject({ method: 'GET', url: '/v1/control-plane/security-posture', headers });
      if (res.statusCode !== 200) throw new Error(`posture read failed ${res.statusCode}: ${res.body.slice(0, 400)}`);
      return res.json();
    };

    const before = await read();
    expect(before.readinessScore).not.toBe(100);

    // Bound the session, enable lockout, record a verified backup. MFA
    // enforcement is deliberately NOT flipped here: it is genuinely enforced at
    // sign-in, so enabling it mid-test correctly invalidates this token — which
    // is the right behaviour and is covered by the auth suite, not here.
    await db.tenantSecurityPolicy.create({
      data: { tenantId: t.id, requireMfa: false, sessionTimeoutMinutes: 15, failedLoginLockout: true, allowedIpRanges: [] },
    });
    await db.backupVerification.create({ data: { tenantId: t.id, status: 'verified', type: 'database' } });

    const after = await read();
    const passing = (r: { postureSignals: Array<{ status: string }> }) =>
      r.postureSignals.filter(s => s.status === 'pass').length;
    expect(passing(after)).toBeGreaterThan(passing(before));
    // Still not perfect — MFA remains unenforced, and the score says so.
    expect(after.readinessScore).not.toBe(100);
    expect(after.auditReady).toBe(false);
  });

  it('every signal names how and when it was observed', async () => {
    const t = await makeTenant();
    const signals = await collectPostureSignals(t.id);
    expect(signals.length).toBeGreaterThan(0);
    for (const s of signals) {
      expect(['runtime_probe', 'db_query', 'config_read']).toContain(s.method);
      expect(['pass', 'fail', 'unknown', 'not_applicable']).toContain(s.status);
      expect(s.detail.length).toBeGreaterThan(0);
      expect(Number.isNaN(Date.parse(s.observedAt))).toBe(false);
    }
  });

  it('unverifiable signals are excluded from the denominator, never counted as passes', () => {
    const base = {
      detail: 'x', method: 'db_query' as const, observedAt: new Date().toISOString(), required: false,
    };
    const report = summarisePosture([
      { key: 'a', title: 'A', status: 'pass', ...base },
      { key: 'b', title: 'B', status: 'fail', ...base },
      { key: 'c', title: 'C', status: 'unknown', ...base },
    ]);
    expect(report.measured).toBe(2);      // the unknown is not in the denominator
    expect(report.completeness).toBe(50); // and did not inflate the numerator
    expect(report.unknown).toBe(1);
  });

  it('a failing REQUIRED signal blocks audit-readiness regardless of percentage', () => {
    const base = { detail: 'x', method: 'db_query' as const, observedAt: new Date().toISOString() };
    const report = summarisePosture([
      { key: 'a', title: 'A', status: 'pass', required: false, ...base },
      { key: 'b', title: 'B', status: 'pass', required: false, ...base },
      { key: 'c', title: 'C', status: 'pass', required: false, ...base },
      { key: 'd', title: 'Backup verified', status: 'fail', required: true, ...base },
    ]);
    expect(report.completeness).toBe(75);
    expect(report.auditReady).toBe(false);
    expect(report.blockers).toContain('Backup verified');
  });

  it('the isolation and append-only signals are probed, not asserted', async () => {
    const t = await makeTenant();
    const signals = await collectPostureSignals(t.id);
    const rls = signals.find(s => s.key === 'tenant_isolation_rls');
    const appendOnly = signals.find(s => s.key === 'audit_append_only');
    expect(rls?.method).toBe('runtime_probe');
    expect(appendOnly?.method).toBe('runtime_probe');
    // Whatever the verdict, it must be a real one — never a hardcoded pass.
    expect(['pass', 'fail', 'unknown']).toContain(rls?.status);
  });
});

describe('the Governance surfaces agree because they share one engine', () => {
  it('Control Plane and Settings report the same posture for the same tenant', async () => {
    const t = await makeTenant();
    const headers = auth(tok(t.id, t.ownerId));

    const cp = await app.inject({ method: 'GET', url: '/v1/control-plane/security-posture', headers });
    const settings = await app.inject({ method: 'GET', url: '/v1/security/posture', headers });
    expect(cp.statusCode).toBe(200);
    expect(settings.statusCode).toBe(200);

    const cpSignals = cp.json().postureSignals as Array<{ key: string; status: string }>;
    const settingsSignals = settings.json().postureSignals as Array<{ key: string; status: string }>;
    expect(cpSignals.length).toBeGreaterThan(0);
    // Same keys, same verdicts — the cross-surface contradiction is impossible now.
    expect(cpSignals.map(s => s.key).sort()).toEqual(settingsSignals.map(s => s.key).sort());
    for (const signal of cpSignals) {
      expect(settingsSignals.find(s => s.key === signal.key)?.status).toBe(signal.status);
    }
  });

  it('both surfaces report the tenant\'s enforced session lifetime, not a constant 15', async () => {
    const t = await makeTenant();
    await db.tenantSecurityPolicy.create({
      data: { tenantId: t.id, requireMfa: false, sessionTimeoutMinutes: 480, failedLoginLockout: false, allowedIpRanges: [] },
    });
    const headers = auth(tok(t.id, t.ownerId));
    const cp = await app.inject({ method: 'GET', url: '/v1/control-plane/security-posture', headers });
    const settings = await app.inject({ method: 'GET', url: '/v1/security/posture', headers });
    expect(cp.json().accessTokenTtlMinutes).toBe(480);
    expect(settings.json().accessTokenTtlMinutes).toBe(480);
  });

  it('the Control Plane score is no longer pinned: it reports a real percentage', async () => {
    const t = await makeTenant();
    const headers = auth(tok(t.id, t.ownerId));
    const res = await app.inject({ method: 'GET', url: '/v1/control-plane/security-posture', headers });
    expect(res.statusCode).toBe(200);
    expect(res.json().readinessScore).not.toBe(100);
    expect(res.json().auditReady).toBe(false);
  });
});
