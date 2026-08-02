# M19 Audit, Privacy, Compliance and Data Lifecycle — Remediation Evidence

Scope: repository technical controls in the remediation lineage of rejected candidates `16401441abd8f07f740a714197dd944321ee81c2` and `b96d92eb5070e2fae7775ccaf55bae392a1349b5`. This is author-produced remediation evidence for a separate independent re-gate, not acceptance, release-integrity freeze, HIPAA/SOC 2/GDPR certification, or legal advice. Managed backup restoration, approved-scanner history, breach determination/notification, organizational policies, workforce training, contracts/BAAs, universal data-class deletion/legal-hold enforcement, vendor deletion attestations, and backup-expiry evidence remain external or incomplete as identified in the inventory.

## Implemented control evidence

- Compliance mutations use transactions with mandatory attributed `AuditEvent` writes and optimistic concurrency. Injected audit failures roll back the governed mutation.
- Readiness scoring counts an `IMPLEMENTED` control only when linked evidence is approved, current, sourced, and hash-bound. The UI continues to state readiness/alignment rather than certification.
- Evidence metadata has tenant-consistent links, database-current deterministic snapshot digests, an advisory-locked append-only version chain, a required actor bound to the authenticated request context, and database validation of snapshot/tenant/sequence/previous hash/row hash. Runtime update/delete privileges remain revoked. Direct `app_rls` adversarial coverage rejects null actors, malformed hashes, false snapshots, actor forgery, wrong sequence/prior hash, cross-tenant writes, and absent context while permitting a legitimate append.
- The dirty upgrade reproduces both rejected paths: the SQL three-valued-logic NULL-actor bypass and a non-null actor with a fabricated snapshot wrapped in a correctly recomputed outer hash. Every stream present before database-derived snapshot binding is treated as independently unprovable, removed, and reset to `PENDING` with a deterministic audit receipt containing the removed version identifiers/count. A persistent restricted marker makes SQL replay a no-op for legitimate post-guard streams. This is a fail-closed reset with retained receipts, not preservation or validation of legacy version rows.
- Evidence approval requires an HTTP(S) source, SHA-256 artifact hash, and current expiry when an expiry exists. Material edits return approved evidence to pending review. File custody/upload is explicitly unavailable.
- Risks, tasks, exceptions, vendors, incidents, access reviews, policies, and retention-policy approvals use constrained vocabularies/lifecycles, tenant-bound references, atomic audit and CAS. Completed/canceled tasks, resolved incidents, and completed/canceled access reviews reject every subsequent API mutation even when status is omitted or repeated; database triggers also reject direct update/delete. Approved policy content remains terminal; new versions/follow-ups preserve history.
- Audit reads are paginated and tenant-scoped. CSV export is capped, excludes metadata, neutralizes spreadsheet formulas, and returns `no-store`.
- Scheduled evidence-expiry, vendor-review, access-review, backup-placeholder, and scan-ingestion operations use tenant locks/dedupe and atomic audit where they write. Backup and scanner gaps remain explicitly unverified/not integrated.
- The operator UI now supports evidence limitations, readiness-score basis, remediation tasks, bounded exceptions, access-review findings/attestation, policy version approval, controller retention attestation, vendor review states, incident resolution, audit pagination/export, and truthful IP-allowlist non-enforcement.
- Tenant-isolation copy no longer guesses that a rollout is in progress. It explicitly sends operators to environment-bound release evidence for deployed RLS topology and runtime-role grants; the repository baseline separately states the repository coverage result and the remaining deployment-evidence boundary.

## Executed candidate gates

| Gate | Result |
|---|---|
| Compliance lifecycle remediation integration | 14/14 PASS on a disposable fresh 109-migration PostgreSQL database; includes direct `app_rls` adversarial hash-chain, terminal-state database probes, and non-guessing isolation copy regression |
| Full table-driven RLS behavior | 1,052/1,052 PASS, including append-only compliance evidence versions |
| RLS catalog | PASS: 143 application tables, 131 protected/FORCE RLS, 544 policies, runtime non-super/non-bypass role owning zero protected tables |
| Dirty legacy upgrade | PASS: reproduces NULL-actor and internally consistent non-null false-snapshot exploits; proves all pre-snapshot-guard streams reset with deterministic receipts and pending-review downgrade; proves replay idempotence preserves a legitimate post-guard append; actor `NOT NULL`, duplicate-review preservation, lifecycle normalization and tenant-consistent FKs also pass |
| Prisma drift | PASS: only exact allowlisted migration-owned objects; 122 composite FKs and 136 indexes |
| Prisma validation, server/frontend typecheck, full ESLint, production build, diff check | PASS in this remediation worktree |

Browser automation was not rerun for this database/API-focused remediation, so no new interactive-browser claim is made. The central release-integrity manifest intentionally remains `REGENERATION_REQUIRED`; it was not regenerated and is not evidence for this unaccepted child. All results above remain subject to a separate non-author independent privacy/evidence re-gate before any feature state is promoted to `COMPLETE`.
