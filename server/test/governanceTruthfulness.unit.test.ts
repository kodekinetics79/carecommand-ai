import 'dotenv/config';
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';

// Guards the "no hardcoded stuff" rule for the Governance module.
//
// Every literal listed here was, at some point, a value the product asserted to
// a customer without looking: a green "append-only" badge on a database whose
// trigger might never have been applied, a `rbac: true` inside a security score,
// a session lifetime of 15 minutes that contradicted the tenant's own policy.
// They are cheap to reintroduce and expensive to notice, so they are pinned.
const read = (path: string) => readFileSync(path, 'utf8');

describe('the Governance module does not assert what it has not checked', () => {
  it('the control-plane security score is gone, not merely renamed', () => {
    const source = read('server/modules/control-plane/routes.ts');
    // The scorer counted a literal `rbac: true`, counted the same secrets
    // expression twice, and tested NODE_ENV while calling it https. It could
    // not return anything but 100% in production. Comments recording the
    // rename are allowed to name it; code is not.
    const code = source.split('\n').filter(line => !line.trim().startsWith('//')).join('\n');
    expect(code).not.toContain('productionReadinessScore');
    // The score must come from the shared engine, and no local check list may
    // feed it. NOTE: `rbacEnabled: true` still exists as a DISPLAY literal in
    // the posture grid (tracked as G-027) — it no longer feeds any score, but
    // it is still asserted rather than probed.
    expect(code).toContain('getPostureReport');
    expect(code).toContain('posture.completeness');
    expect(code).not.toMatch(/const checks = \[/);
  });

  it('no Governance surface reports a hardcoded 15-minute session lifetime', () => {
    for (const path of ['server/modules/control-plane/routes.ts', 'server/modules/settings/routes.ts']) {
      expect(read(path)).not.toContain('accessTokenTtlMinutes: 15');
    }
  });

  it('tenant isolation is probed rather than asserted', () => {
    const source = read('server/modules/control-plane/routes.ts');
    expect(source).not.toContain('tenantIsolationEnabled: true');
    expect(source).toContain("signalPasses('tenant_isolation_rls')");
  });

  it('the compliance page no longer hardcodes posture badges', () => {
    const source = read('src/pages/ComplianceCenter.tsx');
    expect(source).not.toContain('badge badge-emerald">append-only');
    expect(source).not.toContain('app scoping active');
    expect(source).not.toContain('Database RLS rollout in progress');
    // And the MFA badge is no longer red regardless of its value.
    expect(source).not.toContain('badge badge-red">{data.mfaStatus.enforced');
  });

  it('partial credit is gone from compliance scoring', () => {
    for (const path of ['server/modules/compliance/center.ts', 'server/modules/compliance/jobs.ts']) {
      // IN_PROGRESS: 0.5 was the single largest score-inflation mechanism.
      expect(read(path)).not.toContain('IN_PROGRESS: 0.5');
      expect(read(path)).not.toContain('STATUS_WEIGHT');
    }
  });

  it('the readiness score has exactly one definition', () => {
    // A second copy of the formula in the nightly job is how a recorded score
    // and a displayed score drift apart.
    for (const path of ['server/modules/compliance/center.ts', 'server/modules/compliance/jobs.ts']) {
      expect(read(path)).toContain('summariseCoverage');
    }
  });

  it('a connection check does not stamp a sync timestamp', () => {
    const source = read('server/modules/operations/routes.ts');
    const testHandler = source.slice(source.indexOf("/:provider/test'"));
    const handlerBody = testHandler.slice(0, testHandler.indexOf("app.get('/tasks'"));
    // The button contacts no provider; advancing lastSyncAt fabricated freshness.
    expect(handlerBody).not.toContain('lastSyncAt: new Date()');
    expect(handlerBody).toContain('providerContacted: false');
  });

  it('Settings does not claim a provider synced when nothing synced', () => {
    expect(read('src/pages/Settings.tsx')).not.toContain('`Synced ${');
  });

  it('the posture engine never returns a literal pass', () => {
    const source = read('server/lib/posture.ts');
    // Every signal must derive its status; a bare `'pass'` assignment outside a
    // conditional would reintroduce exactly the defect this module removed.
    expect(source).not.toMatch(/status:\s*'pass'\s*,/);
    expect(source).toContain("'unknown'");
  });

  it('the plan location limit is read by the write path that can exceed it', () => {
    expect(read('server/modules/branches/routes.ts')).toContain('resolveLocationAllowance');
  });

  it('admin password recovery is reachable, not just implemented', () => {
    // The endpoint shipped tested and with no UI, so a clinic user who forgot
    // their password had no route back into the product at all.
    expect(read('src/pages/ControlPlane.tsx')).toContain('password-reset');
  });
});
