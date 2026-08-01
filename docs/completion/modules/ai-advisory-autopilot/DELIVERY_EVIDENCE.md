# M15 AI Governance Delivery Evidence

Status: exact repository candidate `b5978f44448e4ffba497949f9780d871da514571` / tree `ce99e3dc6941cbd96eac84d2821d0c06121e1b8f` independently accepted with P0=0, P1=0, P2=0. This is not production approval, HIPAA/SOC 2/GDPR certification, or permission to activate a live AI provider.

## Closed repository risks

- Advisory, AI read/manage and Autopilot read/approve authorities are separate backend permissions. Tenant-wide AI governance endpoints reject branch-bound accounts even when their effective role grants `ai:*`. Branch-bound playbook configuration reads are forbidden. Branch approval reads expose only the fixed `staff-task` playbook presentation and a closed-schema, sanitized action whose parsed branch equals the authenticated branch; unsupported playbooks and malformed, extra-field, unscoped, or other-branch payloads are omitted. The UI preserves the safe approval inbox while hiding unavailable tenant-wide playbook KPIs and false empty states. Branch-bound dismissal is independently bound to the stored `staff-task` playbook key and the parsed action branch, so an unsupported playbook cannot gain mutation authority by imitating the supported payload. Approval and worker execution re-resolve current reviewer authority under the same ordered transaction locks used by user/role/clinic-access mutations.
- Tenant guardrails have a closed enforcement vocabulary. Deterministic phrase blocks run before provider invocation; instruction rules remain subordinate to the immutable non-clinical platform policy. Guardrail mutation and its mandatory audit receipt commit or roll back together.
- Branch-scoped advisory sessions no longer consume unattributed tenant-wide campaign metrics. Clinical/diagnostic requests remain blocked, and provider failures return truthful rule-based results.
- Cloud calls take an atomic conservative UTC-day cost reservation before provider invocation. Concurrent requests cannot race past the daily ceiling; every positive hosted rate produces at least a one-microdollar reservation and metered amount at the persisted precision. Hosted usage is accepted only when prompt and completion counts are finite nonnegative integers, total is a positive integer, and the two components sum exactly to total. Missing usage objects, empty/total-only/components-only, negative, fractional, zero-total, and inconsistent usage fail with `provider_usage_unavailable` while retaining the positive reservation. Ambiguous remote failures also retain the reservation; raw provider errors are not stored. The usage view reports the same UTC period boundary used by enforcement.
- Recommendation and morning-briefing model output is closed-schema selection of canonical evidence keys. The application constructs all displayed/persisted prose and values. Unknown keys, free-form text, obvious identifiers and invalid shapes fail closed or use a deterministic evidence summary.
- Recommendation triage cannot fabricate an `executed` result. Terminal decisions use advisory serialization, compare-and-set state and an atomic audit event.
- Provider health separates configured, healthy and live-verified states. Mock mode identifies itself as synthetic and is never live-verified.

## Executable evidence

- Fresh database: all 106 migrations applied.
- Post-remediation M15 combined regression: 11 files, 96/96 tests passed serially on a disposable restricted-runtime database after all 106 migrations.
- Post-remediation fresh adversarial governance suite: 14/14 passed on a disposable database after all 106 migrations, covering permission separation, tenant-wide AI branch denial, cross-branch Autopilot disclosure/mutation denial, deterministic block/no echo, branch omission, recommendation injection, briefing injection, concurrent budget reservations, missing hosted usage retention, positive Ollama-cloud metering, UTC usage boundaries, terminal triage races, and audit-failure rollback.
- Second-remediation fresh M15 regression: 8 files, 61/61 passed on a disposable restricted-runtime database after all 106 migrations. The run includes the expanded hosted-usage matrix, strict branch approval/playbook sentinel regressions, worker/route authorization, UI partial-source truthfulness, gateway/advisory, and morning-briefing coverage.
- Third-remediation fresh M15 regression: 7 files, 59/59 passed on a disposable database after all 106 migrations. The Autopilot route file passed 17/17, including the exact unsupported-playbook payload-mimic case: branch GET omission, dismissal denial with no approval or audit mutation, tenant-wide unsupported dismissal, and supported own-branch `staff-task` dismissal.
- The expanded adversarial governance file passed all 21 cases, including missing usage object, empty usage, total-only, components-only, negative, fractional, inconsistent, and zero-total hosted usage. The rendered Autopilot truthfulness file passed 7/7, including a branch playbook denial with a still-usable sanitized approval inbox and no inferred KPI/empty-state claims.
- Environment/production-engineering regression: 2 files, 31/31 passed, including the fail-closed cloud-provider configuration profile.
- Behavioral RLS: 1,052/1,052 passed on a fresh disposable database.
- Prisma drift guard: freshly re-passed after the second remediation on a disposable database with exactly 122 migration-owned composite foreign keys and 136 migration-owned indexes.
- API typecheck, full lint and production build: passed.
- Independent exact-candidate release gate: ACCEPT, P0=0/P1=0/P2=0. The reviewer revalidated current-session branch identity, supported-playbook binding, cross-branch/unscoped/malformed/inactive/unauthorized fail-closed paths, tenant-wide intentional behavior, atomic decision/audit behavior, 17/17 exact Autopilot routes, 59/59 deterministic M15 tests, 31/31 production/environment tests, drift, typecheck, lint and build.

The fresh RLS catalog verifier has an inherited release-control failure involving partner-report migration-owned preflight/capture tables and restricted runtime privileges on `PartnerReport`, `User`, and `UserClinicAccess`. It does not identify an M15 behavioral isolation failure, but it remains a repository release blocker assigned to the portal/data-control remediation pod. No overall release acceptance is claimed while that gate is red.

## External activation gates

- Rotate any provider credential disclosed outside the approved secret manager before configuration. No disclosed credential was stored or used by this work.
- Select the approved provider/model and execute vendor security, retention, subprocessors, DPA/BAA and jurisdictional AI review.
- Calibrate real model pricing and monitoring thresholds, run approved prompt-injection/red-team and failover exercises, and retain signed evidence.
- Exercise production Redis/worker recovery and kill-switch procedures with synthetic data.
- Obtain customer clinical/privacy/security and release sign-offs. Human approval remains mandatory; no autonomous clinical action is implemented.
