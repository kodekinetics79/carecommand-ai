# M15 AI Governance Delivery Evidence

Status: repository candidate ready for independent model-risk/security review. This document is delivery evidence, not independent acceptance, production approval, HIPAA/SOC 2/GDPR certification, or permission to activate a live AI provider.

## Closed repository risks

- Advisory, AI read/manage and Autopilot read/approve authorities are separate backend permissions. Tenant-wide AI governance endpoints reject branch-bound accounts even when their effective role grants `ai:*`. Branch reviewers see only approvals explicitly bound to their current branch, and dismiss authority is revalidated against the action branch. Approval and worker execution re-resolve current reviewer authority under the same ordered transaction locks used by user/role/clinic-access mutations.
- Tenant guardrails have a closed enforcement vocabulary. Deterministic phrase blocks run before provider invocation; instruction rules remain subordinate to the immutable non-clinical platform policy. Guardrail mutation and its mandatory audit receipt commit or roll back together.
- Branch-scoped advisory sessions no longer consume unattributed tenant-wide campaign metrics. Clinical/diagnostic requests remain blocked, and provider failures return truthful rule-based results.
- Cloud calls take an atomic conservative UTC-day cost reservation before provider invocation. Concurrent requests cannot race past the daily ceiling; hosted Ollama has a positive configurable estimate; absent/partial hosted usage fails closed while retaining the reservation; ambiguous remote failures retain the reservation; raw provider errors are not stored. The usage view reports the same UTC period boundary used by enforcement.
- Recommendation and morning-briefing model output is closed-schema selection of canonical evidence keys. The application constructs all displayed/persisted prose and values. Unknown keys, free-form text, obvious identifiers and invalid shapes fail closed or use a deterministic evidence summary.
- Recommendation triage cannot fabricate an `executed` result. Terminal decisions use advisory serialization, compare-and-set state and an atomic audit event.
- Provider health separates configured, healthy and live-verified states. Mock mode identifies itself as synthetic and is never live-verified.

## Executable evidence

- Fresh database: all 106 migrations applied.
- Post-remediation M15 combined regression: 11 files, 96/96 tests passed serially on a disposable restricted-runtime database after all 106 migrations.
- Post-remediation fresh adversarial governance suite: 14/14 passed on a disposable database after all 106 migrations, covering permission separation, tenant-wide AI branch denial, cross-branch Autopilot disclosure/mutation denial, deterministic block/no echo, branch omission, recommendation injection, briefing injection, concurrent budget reservations, missing hosted usage retention, positive Ollama-cloud metering, UTC usage boundaries, terminal triage races, and audit-failure rollback.
- Environment/production-engineering regression: 2 files, 31/31 passed, including the fail-closed cloud-provider configuration profile.
- Behavioral RLS: 1,052/1,052 passed on a fresh disposable database.
- Prisma drift guard: freshly passed on a disposable database with exactly 122 migration-owned composite foreign keys and 136 migration-owned indexes.
- API typecheck, full lint and production build: passed.

The fresh RLS catalog verifier has an inherited release-control failure involving partner-report migration-owned preflight/capture tables and restricted runtime privileges on `PartnerReport`, `User`, and `UserClinicAccess`. It does not identify an M15 behavioral isolation failure, but it remains a repository release blocker assigned to the portal/data-control remediation pod. No overall release acceptance is claimed while that gate is red.

## External activation gates

- Rotate any provider credential disclosed outside the approved secret manager before configuration. No disclosed credential was stored or used by this work.
- Select the approved provider/model and execute vendor security, retention, subprocessors, DPA/BAA and jurisdictional AI review.
- Calibrate real model pricing and monitoring thresholds, run approved prompt-injection/red-team and failover exercises, and retain signed evidence.
- Exercise production Redis/worker recovery and kill-switch procedures with synthetic data.
- Obtain customer clinical/privacy/security and release sign-offs. Human approval remains mandatory; no autonomous clinical action is implemented.
