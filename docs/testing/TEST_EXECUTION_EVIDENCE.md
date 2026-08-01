# Test Execution Evidence

Date: 2026-07-31
Environment: local macOS workspace; Node 24; PostgreSQL 17 and Redis 7 local
containers; synthetic data only. No production system or real PHI was accessed.

<!-- CURRENT_RELEASE_EVIDENCE date=2026-07-31; evidence_status=REGENERATION_REQUIRED; binding=tested_tree_sha256_in_machine_manifest; migrations=88; application_tables=139; metadata_tables=1; protected=131; exemptions=8; rls_enabled=131; rls_forced=131; policies=544; direct_adapters=130; function_only=1; behavior=1052; tenant_fks=123; indexes=154; prisma_diff_indexes=137; test_files=118; tests=2165; prod_vulnerabilities=0; signed_packages=624; attestations=209 -->

## Current candidate-lineage evidence

| Command / probe | Result |
|---|---|
| `npm run check` | PASS: Prisma validation, evidence-drift verification, API/application TypeScript, ESLint, and production build |
| `npm run verify:no-production-demo-artifacts` | PASS |
| `npm run verify:release-integrity` | PASS with release blocked: raw artifact integrity, tested-tree mismatch state, and 18 authoritative current documents agree; regeneration remains required |
| `npm run verify:release-ready` | BLOCKED / nonzero exit: evidence status is `REGENERATION_REQUIRED`; this is the fail-closed release gate |
| `npm audit --omit=dev --audit-level=high` | PASS: zero vulnerabilities |
| `npm audit signatures` | PASS: 624 signed packages and 209 attestations |
| `npm run verify:prisma-drift` | PASS: 123 migration-owned composite FKs; 154 managed indexes, 137 Prisma-diff visible |
| `npm run rls:verify` | PASS: 139 application tables, 131 protected, eight exemptions, 544 policies, ENABLE/FORCE 131/131, safe runtime role |
| Disposable `npm run test:rls:behavior` | PASS: all 88 migrations; 1,052/1,052 restricted-role assertions |
| `npm run verify:db-lifecycle` | PASS: 88-migration clean/upgrade/seed/teardown lifecycle |
| `npm test` | Preserved raw artifact PASS: 118 files, 2,165/2,165 tests; current-tree regeneration required |
| `git diff --check` | PASS |

The preserved execution is bound to the tested-tree SHA-256 recorded in the machine
manifest and raw execution context. The Git commit recorded there is informational, not
proof of execution, remote state, or deployment. Repository self-hashes are tamper-evident
consistency checks, not independent attestations; final CI/OIDC/Sigstore provenance remains
an external release requirement. No remote push or deployment was performed in this scope.

## Archived hash-bound checkpoint (not current)

The following row is retained verbatim in substance as historical evidence. It must not be
used as the current catalog, migration, or regression count.

<!-- ARCHIVED_EVIDENCE_BEGIN evidence_commit=499809aa3fbf0b55a7e51e73d70648be89550726; as_of=2026-07-30 -->

| Historical checkpoint | Archived result |
|---|---|
| M09-F02 immutable provider-agent readiness | INDEPENDENT PASS at exact `499809aa3fbf0b55a7e51e73d70648be89550726`: detached fresh 71-migration database and 47/47 focused tests; pod 117/117 receptionist and 962/962 RLS. Exact Retell GET/auth/tag and outbound request/response ID/version contract, stop success/failure, durable INVALID/PAUSED/FAILED circuit, isolated and simultaneous OperationalSignal/StaffTask/AuditEvent outage truthfulness, all same-agent runnable campaign pause, visible retry error, no second dial, V0, tenant/clinic/branch scope, drift attempt/audit, activation/dial freshness and concurrency pass; typecheck, targeted lint, production build and diff check pass |

<!-- ARCHIVED_EVIDENCE_END -->

No mock/contract test is represented as a live Retell, Twilio, Stripe, Stedi, email, or
device-provider transaction. The earlier in-app browser bootstrap failure remains a truthful
historical limitation; no live browser or provider walkthrough is claimed by this checkpoint.
