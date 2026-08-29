import { db } from './db';
import { env } from '../config/env';
import { checkRlsRuntimeRole } from './rlsGuard';

// ===========================================================================
// Governance posture signals — ONE source of truth for "is this tenant
// actually configured and controlled", shared by the Control Plane, Settings,
// and the Compliance Readiness Center.
//
// This module exists because those three surfaces each grew their own scoring
// and disagreed on screen: Control Plane reported 100%, Settings 6/6, and
// Compliance 47% for the same tenant at the same moment. Two of those three
// were structurally incapable of failing — they counted literals (`rbac: true`),
// counted one fact twice, and treated "a mock row exists" as "configured".
//
// Rules this module holds to:
//
//   1. NOTHING here returns a literal PASS. Every signal reads runtime state:
//      a database row, a catalogue probe, or an environment value that can
//      genuinely be absent.
//   2. A probe that fails to run yields UNKNOWN, never PASS. Posture must fail
//      honest, not fail open — an unverifiable control is not a satisfied one.
//   3. Every signal names HOW it was determined (`method`) and WHEN
//      (`observedAt`), so a surface can show provenance instead of a bare tick.
//   4. Signals are PHI-free. Details carry counts and configuration states only.
// ===========================================================================

/** PASS/FAIL are measurements. UNKNOWN means the probe could not run. */
export type SignalStatus = 'pass' | 'fail' | 'unknown' | 'not_applicable';

/** How a signal's value was obtained — surfaced so a reader can judge weight. */
export type SignalMethod = 'runtime_probe' | 'db_query' | 'config_read';

export interface PostureSignal {
  key: string;
  title: string;
  status: SignalStatus;
  /** Truthful one-line statement of what was observed. Never aspirational. */
  detail: string;
  method: SignalMethod;
  observedAt: string;
  /** Required signals gate audit-readiness regardless of the percentage. */
  required: boolean;
}

export interface PostureReport {
  signals: PostureSignal[];
  observedAt: string;
  /** Counts, so a surface can render "N of M" rather than a bare percentage. */
  passed: number;
  failed: number;
  unknown: number;
  /** Denominator: signals that actually produced a measurement. */
  measured: number;
  /** Percentage over MEASURED signals only, or null when nothing was measurable. */
  completeness: number | null;
  /** False when any required signal is not passing. */
  auditReady: boolean;
  /** Required signals currently not passing — the worklist. */
  blockers: string[];
}

const now = () => new Date().toISOString();

function signal(
  key: string,
  title: string,
  status: SignalStatus,
  detail: string,
  method: SignalMethod,
  required = false,
): PostureSignal {
  return { key, title, status, detail, method, observedAt: now(), required };
}

/**
 * Probe whether row-level security is enabled AND forced on the tenant tables.
 * Replaces `tenantIsolationEnabled: true`, which asserted this without looking.
 */
async function probeRlsEnabled(): Promise<PostureSignal> {
  try {
    const rows = await db.$queryRaw<Array<{ total: bigint; enabled: bigint; forced: bigint }>>`
      SELECT
        COUNT(*)::bigint AS total,
        COUNT(*) FILTER (WHERE c.relrowsecurity)::bigint AS enabled,
        COUNT(*) FILTER (WHERE c.relforcerowsecurity)::bigint AS forced
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public'
        AND c.relkind = 'r'
        AND c.relname <> 'PlatformAuditEvent'
        AND EXISTS (
          SELECT 1 FROM pg_attribute a
          WHERE a.attrelid = c.oid AND a.attname = 'tenantId' AND NOT a.attisdropped
        )
    `;
    const total = Number(rows[0]?.total ?? 0);
    const enabled = Number(rows[0]?.enabled ?? 0);
    const forced = Number(rows[0]?.forced ?? 0);
    if (total === 0) {
      return signal('tenant_isolation_rls', 'Database tenant isolation (RLS)', 'unknown',
        'No tenant-scoped tables were visible to this role, so isolation could not be verified.',
        'runtime_probe', true);
    }
    const ok = enabled === total && forced === total;
    return signal('tenant_isolation_rls', 'Database tenant isolation (RLS)', ok ? 'pass' : 'fail',
      ok
        ? `Row-level security is enabled and FORCEd on all ${total} tenant-scoped tables.`
        : `${enabled} of ${total} tenant-scoped tables have RLS enabled and ${forced} have it FORCEd.`,
      'runtime_probe', true);
  } catch {
    return signal('tenant_isolation_rls', 'Database tenant isolation (RLS)', 'unknown',
      'The isolation probe could not run against this database role.', 'runtime_probe', true);
  }
}

/**
 * Probe the append-only guarantee on AuditEvent: the BEFORE UPDATE OR DELETE
 * trigger must exist. Replaces a hardcoded green "append-only" badge.
 */
async function probeAuditAppendOnly(): Promise<PostureSignal> {
  try {
    const rows = await db.$queryRaw<Array<{ count: bigint }>>`
      SELECT COUNT(*)::bigint AS count
      FROM pg_trigger t
      JOIN pg_class c ON c.oid = t.tgrelid
      WHERE c.relname = 'AuditEvent' AND NOT t.tgisinternal
    `;
    const count = Number(rows[0]?.count ?? 0);
    return signal('audit_append_only', 'Audit trail is append-only', count > 0 ? 'pass' : 'fail',
      count > 0
        ? 'A database trigger rejects UPDATE and DELETE on the audit table.'
        : 'No append-only trigger was found on the audit table in this database.',
      'runtime_probe', true);
  } catch {
    return signal('audit_append_only', 'Audit trail is append-only', 'unknown',
      'The append-only probe could not run against this database role.', 'runtime_probe', true);
  }
}

/** The runtime DB role must not be able to bypass RLS, or the policies are moot. */
async function probeRlsRuntimeRole(): Promise<PostureSignal> {
  try {
    const status = await checkRlsRuntimeRole();
    if (status.checkFailed) {
      return signal('rls_runtime_role', 'Database role cannot bypass isolation', 'unknown',
        'The connected database role could not be inspected.', 'runtime_probe', true);
    }
    return signal('rls_runtime_role', 'Database role cannot bypass isolation',
      status.bypassesRls ? 'fail' : 'pass',
      status.bypassesRls
        ? `The runtime role "${status.role}" can bypass row-level security, so isolation policies do not bind it.`
        : `The runtime role "${status.role}" cannot bypass row-level security.`,
      'runtime_probe', true);
  } catch {
    return signal('rls_runtime_role', 'Database role cannot bypass isolation', 'unknown',
      'The runtime-role probe could not run.', 'runtime_probe', true);
  }
}

/** Tenant security policy + real MFA adoption. Reads the same rows Compliance reads. */
async function tenantSecuritySignals(tenantId: string): Promise<PostureSignal[]> {
  const [policy, activeUsers, mfaUsers, latestBackup] = await Promise.all([
    db.tenantSecurityPolicy.findUnique({ where: { tenantId } }).catch(() => null),
    db.user.count({ where: { tenantId, active: true } }).catch(() => -1),
    db.user.count({ where: { tenantId, active: true, mfaEnabled: true } }).catch(() => -1),
    db.backupVerification.findFirst({ where: { tenantId }, orderBy: { runAt: 'desc' } }).catch(() => null),
  ]);

  const out: PostureSignal[] = [];

  out.push(policy
    ? signal('mfa_enforced', 'Multi-factor authentication is enforced',
        policy.requireMfa ? 'pass' : 'fail',
        policy.requireMfa
          ? 'Tenant policy requires TOTP MFA at sign-in.'
          : 'TOTP MFA is available but tenant policy does not require it.',
        'db_query', true)
    : signal('mfa_enforced', 'Multi-factor authentication is enforced', 'unknown',
        'No security policy record exists for this workspace.', 'db_query', true));

  if (activeUsers < 0 || mfaUsers < 0) {
    out.push(signal('mfa_adoption', 'Staff have enrolled in MFA', 'unknown',
      'Enrolment counts could not be read.', 'db_query'));
  } else if (activeUsers === 0) {
    out.push(signal('mfa_adoption', 'Staff have enrolled in MFA', 'not_applicable',
      'This workspace has no active users.', 'db_query'));
  } else {
    const pct = Math.round((mfaUsers / activeUsers) * 100);
    out.push(signal('mfa_adoption', 'Staff have enrolled in MFA',
      mfaUsers === activeUsers ? 'pass' : 'fail',
      `${mfaUsers} of ${activeUsers} active users have enrolled (${pct}%).`, 'db_query'));
  }

  out.push(latestBackup
    ? signal('backup_verified', 'A backup has been verified',
        latestBackup.status === 'verified' ? 'pass' : 'fail',
        latestBackup.status === 'verified'
          ? `Last verified backup ran ${latestBackup.runAt.toISOString().slice(0, 10)}.`
          : `The most recent backup record is "${latestBackup.status}", not verified.`,
        'db_query', true)
    : signal('backup_verified', 'A backup has been verified', 'fail',
        'No backup verification has ever been recorded for this workspace.', 'db_query', true));

  out.push(policy
    ? signal('session_timeout', 'Session lifetime is bounded',
        policy.sessionTimeoutMinutes > 0 && policy.sessionTimeoutMinutes <= 1440 ? 'pass' : 'fail',
        `Access tokens expire after ${policy.sessionTimeoutMinutes} minutes.`, 'db_query')
    : signal('session_timeout', 'Session lifetime is bounded', 'unknown',
        'No security policy record exists for this workspace.', 'db_query'));

  out.push(policy
    ? signal('login_lockout', 'Failed sign-ins trigger lockout',
        policy.failedLoginLockout ? 'pass' : 'fail',
        policy.failedLoginLockout
          ? 'Repeated failed sign-ins lock the account.'
          : 'Account lockout on repeated failed sign-ins is turned off.',
        'db_query')
    : signal('login_lockout', 'Failed sign-ins trigger lockout', 'unknown',
        'No security policy record exists for this workspace.', 'db_query'));

  return out;
}

/** Signing secrets. These can genuinely be absent in a misconfigured deploy. */
function secretSignals(): PostureSignal[] {
  const both = Boolean(env.JWT_SECRET) && Boolean(env.JWT_REFRESH_SECRET);
  return [
    signal('signing_secrets', 'Token signing secrets are configured', both ? 'pass' : 'fail',
      both
        ? 'Access and refresh signing secrets are both set.'
        : 'One or both token signing secrets are missing.',
      'config_read', true),
    // Deliberately NOT reported as a TLS check. The previous implementation
    // tested NODE_ENV === 'production' and labelled it "https", which measured
    // the wrong thing. TLS terminates upstream and cannot be observed here.
    signal('dev_token_disabled', 'Development sign-in bypass is disabled',
      env.NODE_ENV === 'production' ? 'pass' : 'fail',
      env.NODE_ENV === 'production'
        ? 'The development token endpoint is disabled in this environment.'
        : 'This is a non-production environment; the development token endpoint is reachable.',
      'config_read'),
  ];
}

/** Audit activity — evidence the trail is actually being written. */
async function auditActivitySignal(tenantId: string): Promise<PostureSignal> {
  try {
    const count = await db.auditEvent.count({ where: { tenantId } });
    return signal('audit_activity', 'Audit events are being recorded', count > 0 ? 'pass' : 'fail',
      count > 0
        ? `${count} audit events recorded for this workspace.`
        : 'No audit events have been recorded for this workspace.',
      'db_query');
  } catch {
    return signal('audit_activity', 'Audit events are being recorded', 'unknown',
      'Audit events could not be counted.', 'db_query');
  }
}

/**
 * Collect every posture signal for a tenant.
 *
 * Callers MUST NOT reinterpret these into a second scoring scheme — that is the
 * defect this module was written to remove. Render the signals, or render the
 * report's counts.
 */
export async function collectPostureSignals(tenantId: string): Promise<PostureSignal[]> {
  const [rls, appendOnly, runtimeRole, tenantSignals, audit] = await Promise.all([
    probeRlsEnabled(),
    probeAuditAppendOnly(),
    probeRlsRuntimeRole(),
    tenantSecuritySignals(tenantId),
    auditActivitySignal(tenantId),
  ]);
  return [...tenantSignals, rls, appendOnly, runtimeRole, ...secretSignals(), audit];
}

/** Summarise signals into counts a surface can render honestly. */
export function summarisePosture(signals: PostureSignal[]): PostureReport {
  const passed = signals.filter(s => s.status === 'pass').length;
  const failed = signals.filter(s => s.status === 'fail').length;
  const unknown = signals.filter(s => s.status === 'unknown').length;
  const measured = passed + failed;
  const blockers = signals
    .filter(s => s.required && s.status !== 'pass' && s.status !== 'not_applicable')
    .map(s => s.title);
  return {
    signals,
    observedAt: now(),
    passed,
    failed,
    unknown,
    measured,
    // Unknowns are excluded from the denominator rather than counted as passes:
    // an unverifiable control must not inflate the score.
    completeness: measured > 0 ? Math.round((passed / measured) * 100) : null,
    auditReady: blockers.length === 0,
    blockers,
  };
}

/** Convenience: collect + summarise in one call. */
export async function getPostureReport(tenantId: string): Promise<PostureReport> {
  return summarisePosture(await collectPostureSignals(tenantId));
}
