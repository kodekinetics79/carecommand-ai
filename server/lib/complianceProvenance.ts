import type { PostureSignal } from './posture';

// ===========================================================================
// Control provenance — how a compliance control's status is JUSTIFIED.
//
// The defect this addresses: every control status was a hand-written literal in
// the seed (server/modules/compliance/baseline.ts), applied identically to all
// three frameworks. The arithmetic over those literals is deterministic, so
// SOC 2 scored 42%, HIPAA 42%, Internal Baseline 56% and Overall 47% for EVERY
// tenant, forever, until a human edited a dropdown. Those four numbers matched
// the live production tenant to the digit — they measured the seed file, not
// the clinic. A tenant that enabled MFA and verified its backups still read 47%.
//
// Two things fix that:
//
//   1. BINDING. Where the running system can actually observe a control, the
//      control's status is derived from a posture signal instead of a stored
//      claim. Those controls become MACHINE_VERIFIED and move on their own.
//
//   2. SUBSTANTIATION. A control asserted by a human with no evidence attached
//      is UNSUBSTANTIATED and scores zero — it is not a satisfied control, it is
//      an unsupported claim. This is why the honest score for an untouched
//      tenant is far below 47%, and that is the correct number.
//
// Partial credit is deliberately gone. There is no half-effective control in an
// audit opinion; there is a control and an exception. IN_PROGRESS work is
// reported as a separate remaining count, never as fractional readiness.
// ===========================================================================

export type Provenance = 'machine_verified' | 'attested' | 'unsubstantiated';

/**
 * Controls the running system can observe about itself, mapped to the posture
 * signal that observes them. Anything absent from this map cannot currently be
 * machine-verified and must be substantiated by evidence instead.
 *
 * Keys are `ComplianceControl.controlKey` (see compliance/baseline.ts).
 */
export const CONTROL_SIGNAL_BINDINGS: Record<string, string> = {
  mfa_password_policy: 'mfa_enforced',
  audit_logging: 'audit_append_only',
  tenant_isolation: 'tenant_isolation_rls',
  backup_recovery: 'backup_verified',
};

export interface EvaluatedControl {
  id: string;
  frameworkId: string;
  controlKey: string;
  /** The stored, human-set status. Retained for display and for exceptions. */
  storedStatus: string;
  provenance: Provenance;
  /** True only when the control is actually satisfied under the doctrine above. */
  satisfied: boolean;
  /**
   * False when nothing could be determined — an unrunnable probe. Excluded from
   * the denominator so an unverifiable control never inflates or deflates a score.
   */
  measured: boolean;
  /** Truthful sentence explaining the verdict. Shown to the user. */
  basis: string;
}

export interface ControlInput {
  id: string;
  frameworkId: string;
  controlKey: string;
  status: string;
  hasEvidence: boolean;
}

/**
 * Decide each control's provenance and whether it is genuinely satisfied.
 * `signals` come from the shared posture engine.
 */
export function evaluateControls(
  controls: readonly ControlInput[],
  signals: readonly PostureSignal[],
): EvaluatedControl[] {
  const byKey = new Map(signals.map(signal => [signal.key, signal]));

  return controls.map(control => {
    const base = { id: control.id, frameworkId: control.frameworkId, controlKey: control.controlKey, storedStatus: control.status };

    // NOT_APPLICABLE is excluded from scoring entirely, but it is not evidence
    // of compliance either — it is a scoping decision and stays unmeasured.
    if (control.status === 'NOT_APPLICABLE') {
      return { ...base, provenance: 'attested' as const, satisfied: false, measured: false,
        basis: 'Marked not applicable, so it is excluded from scoring.' };
    }

    const signalKey = CONTROL_SIGNAL_BINDINGS[control.controlKey];
    const signal = signalKey ? byKey.get(signalKey) : undefined;

    if (signal) {
      if (signal.status === 'unknown') {
        return { ...base, provenance: 'machine_verified' as const, satisfied: false, measured: false,
          basis: `Could not be verified: ${signal.detail}` };
      }
      return {
        ...base,
        provenance: 'machine_verified' as const,
        satisfied: signal.status === 'pass',
        measured: true,
        basis: signal.detail,
      };
    }

    // No binding: the control rests on a human claim, which only counts when
    // something backs it up.
    if (!control.hasEvidence) {
      return { ...base, provenance: 'unsubstantiated' as const, satisfied: false, measured: true,
        basis: 'Asserted, but no evidence is attached to support it.' };
    }
    return {
      ...base,
      provenance: 'attested' as const,
      satisfied: control.status === 'IMPLEMENTED',
      measured: true,
      basis: control.status === 'IMPLEMENTED'
        ? 'Attested by a reviewer with evidence attached.'
        : `Evidence is attached but the control is recorded as ${control.status.toLowerCase().replace('_', ' ')}.`,
    };
  });
}

export interface CoverageBreakdown {
  /** Percentage over MEASURED controls only, or null when nothing was measurable. */
  score: number | null;
  satisfied: number;
  measured: number;
  unmeasured: number;
  machineVerified: number;
  attested: number;
  unsubstantiated: number;
  /** Controls recorded as in-progress. Reported separately, never as partial credit. */
  inProgress: number;
}

export function summariseCoverage(evaluated: readonly EvaluatedControl[]): CoverageBreakdown {
  const measured = evaluated.filter(control => control.measured);
  const satisfied = measured.filter(control => control.satisfied).length;
  return {
    score: measured.length > 0 ? Math.round((satisfied / measured.length) * 100) : null,
    satisfied,
    measured: measured.length,
    unmeasured: evaluated.length - measured.length,
    machineVerified: evaluated.filter(control => control.provenance === 'machine_verified').length,
    attested: evaluated.filter(control => control.provenance === 'attested').length,
    unsubstantiated: evaluated.filter(control => control.provenance === 'unsubstantiated').length,
    inProgress: evaluated.filter(control => control.storedStatus === 'IN_PROGRESS').length,
  };
}
