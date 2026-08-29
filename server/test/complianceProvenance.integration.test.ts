import 'dotenv/config';
import { describe, it, expect } from 'vitest';
import { evaluateControls, summariseCoverage } from '../lib/complianceProvenance';
import { COMPLIANCE_FRAMEWORKS, CONTROL_SIGNAL_BINDINGS, expectedControlKeys, requirementsForSignal } from '../lib/complianceCatalog';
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
    const evaluated = evaluateControls([control('CC6.7', 'IMPLEMENTED', false)], []);
    expect(evaluated[0].provenance).toBe('unsubstantiated');
    expect(evaluated[0].satisfied).toBe(false);
    expect(evaluated[0].measured).toBe(true);
    expect(summariseCoverage(evaluated).score).toBe(0);
  });

  it('the same control WITH evidence attached becomes attested and counts', () => {
    const evaluated = evaluateControls([control('CC6.7', 'IMPLEMENTED', true)], []);
    expect(evaluated[0].provenance).toBe('attested');
    expect(evaluated[0].satisfied).toBe(true);
    expect(summariseCoverage(evaluated).score).toBe(100);
  });

  it('a bound control is MACHINE_VERIFIED and follows the live signal, not the stored status', () => {
    // Stored status claims IMPLEMENTED; the system observes MFA is not enforced.
    const evaluated = evaluateControls(
      [control('CC6.6', 'IMPLEMENTED', true)],
      [signal('mfa_enforced', 'fail')],
    );
    expect(evaluated[0].provenance).toBe('machine_verified');
    expect(evaluated[0].satisfied).toBe(false); // the claim does not override the observation
  });

  it('the same control passes once the system actually observes the control in place', () => {
    const evaluated = evaluateControls(
      [control('CC6.6', 'NOT_IMPLEMENTED', false)],
      [signal('mfa_enforced', 'pass')],
    );
    expect(evaluated[0].satisfied).toBe(true); // observation beats a stale stored status too
  });

  it('an unrunnable probe is UNMEASURED — never a pass, never a fail', () => {
    const evaluated = evaluateControls(
      [control('CC6.1', 'IMPLEMENTED', true)],
      [signal('tenant_isolation_rls', 'unknown')],
    );
    expect(evaluated[0].measured).toBe(false);
    expect(evaluated[0].satisfied).toBe(false);
    expect(summariseCoverage(evaluated).score).toBeNull(); // nothing measurable
    expect(summariseCoverage(evaluated).unmeasured).toBe(1);
  });

  it('NOT_APPLICABLE is excluded from scoring and is not treated as compliance', () => {
    const evaluated = evaluateControls(
      [control('CC9.2', 'NOT_APPLICABLE', false), control('CC6.7', 'IMPLEMENTED', true)],
      [],
    );
    const coverage = summariseCoverage(evaluated);
    expect(coverage.measured).toBe(1);
    expect(coverage.score).toBe(100);
    expect(coverage.unmeasured).toBe(1);
  });

  it('there is no partial credit: IN_PROGRESS is reported separately, not as half a control', () => {
    const evaluated = evaluateControls(
      [control('CC8.1', 'IN_PROGRESS', true), control('CC6.7', 'IMPLEMENTED', true)],
      [],
    );
    const coverage = summariseCoverage(evaluated);
    expect(coverage.score).toBe(50);      // 1 of 2 satisfied, not 75%
    expect(coverage.inProgress).toBe(1);  // surfaced as remaining work instead
  });

  it('every binding names a requirement the catalogue actually defines', () => {
    const allKeys = new Set(COMPLIANCE_FRAMEWORKS.flatMap(f => f.controls.map(c => c.key)));
    for (const controlKey of Object.keys(CONTROL_SIGNAL_BINDINGS)) {
      // A binding pointing at a requirement that no longer exists would silently
      // demote that requirement to "unsubstantiated" forever.
      expect(allKeys.has(controlKey)).toBe(true);
    }
  });
});

describe('the frameworks are no longer copies of each other', () => {
  it('SOC 2 and HIPAA define different requirement sets', () => {
    const soc2 = expectedControlKeys('soc2_readiness');
    const hipaa = expectedControlKeys('hipaa_alignment');
    expect(soc2.size).toBeGreaterThan(0);
    expect(hipaa.size).toBeGreaterThan(0);
    // The defect: the same twelve rows were cloned into both, so their scores
    // were arithmetically incapable of differing.
    expect([...soc2].some(key => hipaa.has(key))).toBe(false);
  });

  it('every requirement carries a citable reference, not a generic category name', () => {
    for (const key of expectedControlKeys('soc2_readiness')) {
      expect(key).toMatch(/^(CC|A)\d/);          // Trust Services Criteria
    }
    for (const key of expectedControlKeys('hipaa_alignment')) {
      expect(key).toMatch(/^164\.\d{3}/);        // 45 CFR §164
    }
  });

  it('the two frameworks can produce DIFFERENT scores from the same system state', () => {
    const build = (frameworkKey: string, frameworkId: string) =>
      [...expectedControlKeys(frameworkKey)].map(key => control(key, 'NOT_IMPLEMENTED', false, frameworkId));
    // One observed system: MFA on, backups unverified.
    const signals = [
      signal('mfa_enforced', 'pass'),
      signal('backup_verified', 'fail'),
      signal('audit_append_only', 'pass'),
      signal('tenant_isolation_rls', 'pass'),
      signal('audit_activity', 'pass'),
    ];
    const soc2 = summariseCoverage(evaluateControls(build('soc2_readiness', 'soc2'), signals));
    const hipaa = summariseCoverage(evaluateControls(build('hipaa_alignment', 'hipaa'), signals));
    expect(soc2.measured).not.toBe(hipaa.measured);
    expect(soc2.score).not.toBe(47);
    expect(hipaa.score).not.toBe(47);
  });

  it('one observation answers the same requirement across frameworks — the crosswalk', () => {
    const answered = requirementsForSignal('mfa_enforced');
    // Enforcing MFA satisfies a SOC 2 criterion, a HIPAA safeguard, and our own
    // baseline at once. That relationship IS the crosswalk.
    const frameworks = new Set(answered.map(item => item.framework));
    expect(frameworks.size).toBeGreaterThanOrEqual(3);
    expect(answered.map(item => item.key)).toContain('CC6.6');
    expect(answered.map(item => item.key)).toContain('164.312(d)');
  });

  it('a freshly seeded framework starts near zero, not at a comfortable middle', () => {
    const controls = [...expectedControlKeys('hipaa_alignment')].map(key => control(key, 'NOT_IMPLEMENTED', false, 'hipaa'));
    const coverage = summariseCoverage(evaluateControls(controls, [
      signal('mfa_enforced', 'fail'), signal('backup_verified', 'fail'),
      signal('audit_append_only', 'fail'), signal('tenant_isolation_rls', 'fail'),
      signal('audit_activity', 'fail'),
    ]));
    expect(coverage.score).toBe(0);
    expect(coverage.satisfied).toBe(0);
  });
});
