// ===========================================================================
// Compliance control catalogue — the single source of truth for what each
// framework requires, what the running system can observe about it, and how
// one observation satisfies several frameworks at once.
//
// This replaces a seed that cloned the SAME twelve generic categories into all
// three frameworks. Because the control sets were identical, SOC 2 and HIPAA
// were arithmetically incapable of differing — the live tenant reported 42% for
// both, and would have done so forever. There was also no Trust Services
// Criterion reference and no §164 citation anywhere in the repository, so no
// row could be mapped to a requirement by an assessor.
//
// Two things follow from keying controls by their requirement:
//
//   1. The frameworks genuinely differ. SOC 2 asks for change management and
//      vendor due diligence; the HIPAA Security Rule asks for a risk analysis,
//      workforce training, and business associate contracts. Different sets,
//      different denominators, different scores.
//
//   2. The CROSSWALK is expressed by the signal, not by a mapping table. When
//      several requirements name the same `signal`, one observation satisfies
//      all of them — which is what a crosswalk is. Enforcing MFA answers SOC 2
//      CC6.6, HIPAA §164.312(d), and our own baseline simultaneously, and it is
//      observed once.
//
// Seeded statuses are NOT_IMPLEMENTED throughout, deliberately. A control is
// satisfied when it is observed or evidenced, never because a seed file said so.
// ===========================================================================

export interface ControlDefinition {
  /** The requirement reference. Doubles as `ComplianceControl.controlKey`. */
  key: string;
  /** Domain grouping for the UI. */
  category: string;
  title: string;
  description: string;
  /**
   * Posture signal that observes this requirement, when the running system can.
   * Requirements sharing a signal are crosswalked by construction.
   */
  signal?: string;
}

export interface FrameworkDefinition {
  key: string;
  name: string;
  description: string;
  weight: number;
  controls: ControlDefinition[];
}

const SOC2_CONTROLS: ControlDefinition[] = [
  { key: 'CC6.1', category: 'access', title: 'Logical access controls restrict who reaches what',
    description: 'Logical access security software and architecture restrict access to protected information assets.',
    signal: 'tenant_isolation_rls' },
  { key: 'CC6.2', category: 'access', title: 'Access is registered and authorised before it is granted',
    description: 'Registration and authorisation of new internal and external users prior to issuing credentials.' },
  { key: 'CC6.3', category: 'access', title: 'Access follows least privilege and is reviewed',
    description: 'Access to data and functions is based on roles and least privilege, and is modified or removed as roles change.' },
  { key: 'CC6.6', category: 'access', title: 'Multi-factor authentication protects sign-in',
    description: 'Logical access security measures protect against threats from sources outside the system boundary.',
    signal: 'mfa_enforced' },
  { key: 'CC6.7', category: 'data', title: 'Data in transit is protected',
    description: 'Transmission, movement, and removal of information is restricted to authorised users and protected in transit.' },
  { key: 'CC6.8', category: 'data', title: 'Unauthorised software cannot alter records',
    description: 'Controls prevent or detect unauthorised or malicious software, and unauthorised modification of records.',
    signal: 'audit_append_only' },
  { key: 'CC7.1', category: 'monitoring', title: 'Vulnerabilities are detected',
    description: 'Detection and monitoring procedures identify configuration changes and susceptibilities to newly discovered vulnerabilities.' },
  { key: 'CC7.2', category: 'monitoring', title: 'Anomalies are monitored and recorded',
    description: 'System components are monitored for anomalies indicative of malicious acts, natural disasters, and errors.',
    signal: 'audit_activity' },
  { key: 'CC7.3', category: 'incident', title: 'Security events are evaluated',
    description: 'Identified security events are evaluated to determine whether they constitute a security incident.' },
  { key: 'CC7.4', category: 'incident', title: 'Incidents are responded to and resolved',
    description: 'A documented incident response programme contains, remediates, and communicates security incidents.' },
  { key: 'CC8.1', category: 'change', title: 'Changes are authorised, tested, and recorded',
    description: 'Changes to infrastructure, data, software, and procedures are authorised, designed, tested, and approved.' },
  { key: 'CC9.2', category: 'vendor', title: 'Vendors are assessed and monitored',
    description: 'Vendors and business partners are assessed for risk and monitored on an ongoing basis.' },
  { key: 'A1.2', category: 'resilience', title: 'Backups are taken and recovery is verified',
    description: 'Environmental protections, backup processes, and recovery infrastructure are authorised, designed, and tested.',
    signal: 'backup_verified' },
];

const HIPAA_CONTROLS: ControlDefinition[] = [
  { key: '164.308(a)(1)(ii)(A)', category: 'risk', title: 'A security risk analysis has been conducted',
    description: 'An accurate and thorough assessment of the potential risks and vulnerabilities to the confidentiality, integrity, and availability of ePHI.' },
  { key: '164.308(a)(1)(ii)(B)', category: 'risk', title: 'Identified risks are actively reduced',
    description: 'Security measures sufficient to reduce risks and vulnerabilities to a reasonable and appropriate level.' },
  { key: '164.308(a)(1)(ii)(D)', category: 'monitoring', title: 'System activity is reviewed regularly',
    description: 'Procedures to regularly review records of information system activity, such as audit logs and access reports.',
    signal: 'audit_activity' },
  { key: '164.308(a)(3)(ii)(C)', category: 'access', title: 'Access is terminated when a role ends',
    description: 'Procedures for terminating access to ePHI when workforce membership or role ends.' },
  { key: '164.308(a)(4)(ii)(B)', category: 'access', title: 'Access to records is authorised and isolated',
    description: 'Policies for authorising access to ePHI that are consistent with the applicable requirements of the Privacy Rule.',
    signal: 'tenant_isolation_rls' },
  { key: '164.308(a)(5)(ii)(A)', category: 'workforce', title: 'Workforce receives security awareness training',
    description: 'A security awareness and training programme for all members of the workforce.' },
  { key: '164.308(a)(6)(ii)', category: 'incident', title: 'Security incidents are identified and responded to',
    description: 'Identify and respond to suspected or known security incidents, mitigate harmful effects, and document outcomes.' },
  { key: '164.308(a)(7)(ii)(A)', category: 'resilience', title: 'An exact copy of records can be retrieved',
    description: 'Procedures to create and maintain retrievable exact copies of electronic protected health information.',
    signal: 'backup_verified' },
  { key: '164.308(b)(1)', category: 'vendor', title: 'Business associate contracts are in place',
    description: 'Written contracts with business associates that will create, receive, maintain, or transmit ePHI on our behalf.' },
  { key: '164.312(a)(2)(i)', category: 'access', title: 'Every user is uniquely identified',
    description: 'Assign a unique name and/or number for identifying and tracking user identity.' },
  { key: '164.312(a)(2)(iv)', category: 'data', title: 'Records are encrypted at rest',
    description: 'A mechanism to encrypt and decrypt electronic protected health information.' },
  { key: '164.312(b)', category: 'monitoring', title: 'Audit controls record access to records',
    description: 'Hardware, software, and procedural mechanisms that record and examine activity in systems containing ePHI.',
    signal: 'audit_append_only' },
  { key: '164.312(d)', category: 'access', title: 'Person or entity authentication is verified',
    description: 'Procedures to verify that a person or entity seeking access to ePHI is the one claimed.',
    signal: 'mfa_enforced' },
  { key: '164.312(e)(1)', category: 'data', title: 'Transmissions are protected',
    description: 'Technical security measures to guard against unauthorised access to ePHI transmitted over a network.' },
];

const INTERNAL_CONTROLS: ControlDefinition[] = [
  { key: 'int.isolation.rls', category: 'access', title: 'Row-level security is enabled and forced',
    description: 'Every tenant-scoped table enforces row-level security at the database, not only in application code.',
    signal: 'tenant_isolation_rls' },
  { key: 'int.isolation.role', category: 'access', title: 'The runtime database role cannot bypass isolation',
    description: 'The connecting role is not a superuser and does not hold BYPASSRLS, so isolation policies actually bind it.',
    signal: 'rls_runtime_role' },
  { key: 'int.audit.append_only', category: 'monitoring', title: 'The audit trail rejects updates and deletes',
    description: 'A database trigger prevents mutation of recorded audit events.',
    signal: 'audit_append_only' },
  { key: 'int.audit.activity', category: 'monitoring', title: 'Audit events are being written',
    description: 'The workspace has a live audit trail rather than an empty table.',
    signal: 'audit_activity' },
  { key: 'int.auth.mfa', category: 'access', title: 'Tenant policy requires multi-factor authentication',
    description: 'TOTP multi-factor authentication is required at sign-in by workspace policy.',
    signal: 'mfa_enforced' },
  { key: 'int.auth.mfa_adoption', category: 'access', title: 'Staff have enrolled in multi-factor authentication',
    description: 'Every active user in the workspace has completed MFA enrolment.',
    signal: 'mfa_adoption' },
  { key: 'int.auth.session', category: 'access', title: 'Session lifetime is bounded',
    description: 'Access tokens expire on a workspace-configured schedule.',
    signal: 'session_timeout' },
  { key: 'int.auth.lockout', category: 'access', title: 'Repeated failed sign-ins lock the account',
    description: 'Account lockout is enabled for repeated failed authentication attempts.',
    signal: 'login_lockout' },
  { key: 'int.resilience.backup', category: 'resilience', title: 'A backup has been verified',
    description: 'A backup verification has been recorded and its status is verified rather than merely attempted.',
    signal: 'backup_verified' },
  { key: 'int.secrets.signing', category: 'data', title: 'Token signing secrets are configured',
    description: 'Access and refresh signing secrets are present in the deployment configuration.',
    signal: 'signing_secrets' },
  { key: 'int.webhooks.signed', category: 'change', title: 'Inbound webhooks are signature-verified',
    description: 'Payment and voice webhooks are verified by signature, and unsigned requests are refused in production.' },
  { key: 'int.change.idempotency', category: 'change', title: 'Money and webhook writes are idempotent',
    description: 'Database-backed idempotency keys protect payment and webhook writes against replay.' },
];

export const COMPLIANCE_FRAMEWORKS: FrameworkDefinition[] = [
  {
    key: 'soc2_readiness',
    name: 'SOC 2 Readiness',
    description: 'Readiness alignment to the SOC 2 Trust Services Criteria. This is a readiness posture, not a certification, and not an audit opinion.',
    weight: 1,
    controls: SOC2_CONTROLS,
  },
  {
    key: 'hipaa_alignment',
    name: 'HIPAA Security Rule Alignment',
    description: 'Alignment to the HIPAA Security Rule administrative, physical, and technical safeguards. Not a certification and not a legal determination.',
    weight: 1,
    controls: HIPAA_CONTROLS,
  },
  {
    key: 'internal_baseline',
    name: 'Internal Security Baseline',
    description: 'CareCommand internal security baseline. These are the controls the platform can observe about itself.',
    weight: 1,
    controls: INTERNAL_CONTROLS,
  },
];

/**
 * Requirement key → posture signal, across every framework.
 *
 * Requirements that share a signal are crosswalked: one observation satisfies
 * each of them. This map is derived rather than hand-maintained so a control
 * and its binding cannot drift apart.
 */
export const CONTROL_SIGNAL_BINDINGS: Record<string, string> = Object.fromEntries(
  COMPLIANCE_FRAMEWORKS.flatMap(framework =>
    framework.controls.filter(control => control.signal).map(control => [control.key, control.signal as string])),
);

/** Requirement keys a framework is expected to contain, for seed reconciliation. */
export function expectedControlKeys(frameworkKey: string): Set<string> {
  const framework = COMPLIANCE_FRAMEWORKS.find(item => item.key === frameworkKey);
  return new Set((framework?.controls ?? []).map(control => control.key));
}

/** Every requirement that a given signal answers. Used to explain the crosswalk. */
export function requirementsForSignal(signalKey: string): Array<{ framework: string; key: string; title: string }> {
  return COMPLIANCE_FRAMEWORKS.flatMap(framework =>
    framework.controls
      .filter(control => control.signal === signalKey)
      .map(control => ({ framework: framework.name, key: control.key, title: control.title })));
}
