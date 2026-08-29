import 'dotenv/config';
import { describe, it, expect } from 'vitest';
import { evaluateControls, summariseCoverage, CONTROL_SIGNAL_BINDINGS } from '../lib/complianceProvenance';
import type { PostureSignal } from '../lib/posture';

// Harness for the compliance scoring doctrine (server/lib/complianceProvenance.ts).
//
// The defect: control statuses were hand-written literals in the seed, cloned
// identically into all three frameworks, so the arithmetic produced SOC 2 42%,
// HIPAA 42%, Internal Baseline 56% and Overall 47% for EVERY tenant on day one
// — matching the live production tenant to the digit. The number measured the
// seed file, not the clinic, and could not move when the clinic improved.
//
// These tests pin the properties that make the score a measurement.

const signal = (key: string, status: PostureSignal['status']): PostureSignal => ({
  key, title: key, status, detail: `${key} is ${status}`,
  method: 'db_query', observedAt: new Date().toISOString(), required: false,
});

const control = (controlKey: string, status: string, hasEvidence: boolean, frameworkId = 'f1') =>
  ({ id: `${frameworkId}-${controlKey}`, frameworkId, controlKey, status, hasEvidence });

describe('control provenance', () => {
  it('an IMPLEMENTED control with no evidence is UNSUBSTANTIATED and scores zero', () => {
    const evaluated = evaluateControls([control('encryption', 'IMPLEMENTED', false)], []);
    expect(evaluated[0].provenance).toBe('unsubstantiated');
    expect(evaluated[0].satisfied).toBe(false);
    expect(evaluated[0].measured).toBe(true);
    expect(summariseCoverage(evaluated).score).toBe(0);
  });

  it('the same control WITH evidence attached becomes attested and counts', () => {
    const evaluated = evaluateControls([control('encryption', 'IMPLEMENTED', true)], []);
    expect(evaluated[0].provenance).toBe('attested');
    expect(evaluated[0].satisfied).toBe(true);
    expect(summariseCoverage(evaluated).score).toBe(100);
  });

  it('a bound control is MACHINE_VERIFIED and follows the live signal, not the stored status', () => {
    // Stored status claims IMPLEMENTED; the system observes MFA is not enforced.
    const evaluated = evaluateControls(
      [control('mfa_password_policy', 'IMPLEMENTED', true)],
      [signal('mfa_enforced', 'fail')],
    );
    expect(evaluated[0].provenance).toBe('machine_verified');
    expect(evaluated[0].satisfied).toBe(false); // the claim does not override the observation
  });

  it('the same control passes once the system actually observes the control in place', () => {
    const evaluated = evaluateControls(
      [control('mfa_password_policy', 'NOT_IMPLEMENTED', false)],
      [signal('mfa_enforced', 'pass')],
    );
    expect(evaluated[0].satisfied).toBe(true); // observation beats a stale stored status too
  });

  it('an unrunnable probe is UNMEASURED — never a pass, never a fail', () => {
    const evaluated = evaluateControls(
      [control('tenant_isolation', 'IMPLEMENTED', true)],
      [signal('tenant_isolation_rls', 'unknown')],
    );
    expect(evaluated[0].measured).toBe(false);
    expect(evaluated[0].satisfied).toBe(false);
    expect(summariseCoverage(evaluated).score).toBeNull(); // nothing measurable
    expect(summariseCoverage(evaluated).unmeasured).toBe(1);
  });

  it('NOT_APPLICABLE is excluded from scoring and is not treated as compliance', () => {
    const evaluated = evaluateControls(
      [control('vendor_management', 'NOT_APPLICABLE', false), control('encryption', 'IMPLEMENTED', true)],
      [],
    );
    const coverage = summariseCoverage(evaluated);
    expect(coverage.measured).toBe(1);
    expect(coverage.score).toBe(100);
    expect(coverage.unmeasured).toBe(1);
  });

  it('there is no partial credit: IN_PROGRESS is reported separately, not as half a control', () => {
    const evaluated = evaluateControls(
      [control('change_management', 'IN_PROGRESS', true), control('encryption', 'IMPLEMENTED', true)],
      [],
    );
    const coverage = summariseCoverage(evaluated);
    expect(coverage.score).toBe(50);      // 1 of 2 satisfied, not 75%
    expect(coverage.inProgress).toBe(1);  // surfaced as remaining work instead
  });

  it('every binding names a control key the seed actually creates', async () => {
    const baseline = await import('../modules/compliance/baseline');
    const source = (await import('node:fs')).readFileSync('server/modules/compliance/baseline.ts', 'utf8');
    expect(typeof baseline.seedComplianceBaseline).toBe('function');
    for (const controlKey of Object.keys(CONTROL_SIGNAL_BINDINGS)) {
      // A binding pointing at a control that no longer exists would silently
      // demote that control to "unsubstantiated" forever.
      expect(source).toContain(`'${controlKey}'`);
    }
  });
});

describe('the seeded baseline no longer produces a fixed 47%', () => {
  // The exact 12 categories the seed writes, with their seeded statuses.
  const SEEDED: Array<[string, string]> = [
    ['access_control', 'IMPLEMENTED'],
    ['mfa_password_policy', 'IN_PROGRESS'],
    ['audit_logging', 'IMPLEMENTED'],
    ['tenant_isolation', 'IN_PROGRESS'],
    ['encryption', 'IN_PROGRESS'],
    ['backup_recovery', 'NOT_IMPLEMENTED'],
    ['incident_response', 'NOT_IMPLEMENTED'],
    ['vendor_management', 'NOT_IMPLEMENTED'],
    ['change_management', 'IN_PROGRESS'],
    ['risk_management', 'NOT_IMPLEMENTED'],
    ['data_retention', 'IN_PROGRESS'],
    ['monitoring_alerting', 'IN_PROGRESS'],
  ];

  it('an untouched tenant with no evidence scores far below the old constant', () => {
    const controls = SEEDED.map(([key, status]) => control(key, status, false));
    // A realistic day-one posture: nothing configured yet.
    const signals = [
      signal('mfa_enforced', 'fail'),
      signal('audit_append_only', 'pass'),
      signal('tenant_isolation_rls', 'pass'),
      signal('backup_verified', 'fail'),
    ];
    const coverage = summariseCoverage(evaluateControls(controls, signals));
    expect(coverage.score).not.toBe(42);
    expect(coverage.score).not.toBe(47);
    // 2 of 12 satisfied (the two genuinely-observed passing controls).
    expect(coverage.satisfied).toBe(2);
    expect(coverage.measured).toBe(12);
    expect(coverage.score).toBe(17);
    // 8 controls rest on nothing at all.
    expect(coverage.unsubstantiated).toBe(8);
    expect(coverage.machineVerified).toBe(4);
  });

  it('the score RISES when the clinic actually does the work', () => {
    const controls = SEEDED.map(([key, status]) => control(key, status, false));
    const before = summariseCoverage(evaluateControls(controls, [
      signal('mfa_enforced', 'fail'), signal('audit_append_only', 'pass'),
      signal('tenant_isolation_rls', 'pass'), signal('backup_verified', 'fail'),
    ]));
    // The clinic enforces MFA and verifies a backup, and attaches evidence.
    const after = summariseCoverage(evaluateControls(
      SEEDED.map(([key, status]) => control(key, status === 'IN_PROGRESS' ? 'IMPLEMENTED' : status, true)),
      [signal('mfa_enforced', 'pass'), signal('audit_append_only', 'pass'),
       signal('tenant_isolation_rls', 'pass'), signal('backup_verified', 'pass')],
    ));
    expect(after.score!).toBeGreaterThan(before.score!);
    expect(after.unsubstantiated).toBe(0);
  });
});
