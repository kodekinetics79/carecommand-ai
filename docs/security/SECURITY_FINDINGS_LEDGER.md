# Security Findings Ledger

Current evidence date: 2026-07-31.

<!-- CURRENT_RELEASE_EVIDENCE date=2026-07-31; evidence_status=REGENERATION_REQUIRED; binding=tested_tree_sha256_in_machine_manifest; migrations=88; application_tables=139; metadata_tables=1; protected=131; exemptions=8; rls_enabled=131; rls_forced=131; policies=544; direct_adapters=130; function_only=1; behavior=1052; tenant_fks=123; indexes=154; prisma_diff_indexes=137; test_files=118; tests=2165; prod_vulnerabilities=0; signed_packages=624; attestations=209 -->

| ID | Severity | Finding | Resolution | Evidence | Status |
|---|---|---|---|---|---|
| SEC-RC-001 | P0 | Tenant runtime could bypass isolation in an unsafe database posture | Production boot validates the restricted runtime role; 131 tables use forced RLS | 88-migration catalog/lifecycle and 1,052 behavioral assertions | CLOSED locally |
| SEC-RC-002 | P0 | Platform and tenant data planes could share an over-privileged client | Dedicated `app_platform` client/role, privilege checks and no fallback | Platform database-plane integration tests | CLOSED |
| SEC-RC-003 | P0 | Public/receptionist/webhook entry points could resolve ambiguous tenant context | Signed ingress and fail-closed destination/tenant resolution | Ingress, receptionist and RLS tests | CLOSED |
| SEC-RC-004 | P1 | Login failure differences exposed account state | Uniform response and password-work behavior with fail-closed throttling | Platform auth hardening tests | CLOSED |
| SEC-RC-005 | P1 | Payment and audit side effects could race under duplicate delivery | Advisory locks, terminal checks and transactionally durable audit | Payment concurrency and audit durability tests | CLOSED |
| SEC-RC-006 | P1 | Pilot profile could be selected without production-mode operational controls | Profile now requires production mode, platform plane, HTTPS callbacks/origins, queues and protected metrics | `envSchema.test.ts` and `productionEngineering.test.ts`; independent 28/28 retest | CLOSED |
| SEC-RC-007 | P1 | Split-site pilot cookies could remain `SameSite=Lax`, breaking refresh/logout while posture output stayed misleading | Pilot/enterprise require `SameSite=None`; posture reflects configured value | Environment, auth and browser acceptance at `a07ba0f` / `3ac14ac` | CLOSED |
| SEC-RC-008 | P2 | Public URL and migration-owner checks admitted ambiguous aliases or required excess release-job secrets | Strict public host/origin validation; explicit migration principal with optional runtime comparisons | Adversarial URL/principal tests and independent shell execution | CLOSED |
| SEC-RC-009 | P1 | Authoritative release/compliance evidence became numerically stale and asserted a current immutable tag not present at the candidate | Canonical machine-readable candidate-lineage manifest, 13-document marker verification, structural count checks, and explicit untagged/NO-GO truth | `verify:release-integrity` and `currentReleaseEvidence.test.ts` | CLOSED locally; independent re-review pending |

No repository P0/P1/P2 item may be moved to an external activation list. The
ledger is updated after every independent challenge; certification and deployed
operating evidence remain separate from code-level closure.
