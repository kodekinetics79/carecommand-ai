# M18 Inventory, Partner Reports and Tenant Integrations — Feature Inventory

Pod: Integration Operations Pod. Data classification: INTERNAL; partner payloads may contain PHI and require a separately approved data-flow review. Dependencies: M01–M07 and M19–M24.

Status meanings: **VERIFIED** means the listed local automated evidence passed. **PARTIAL** means production acceptance is not yet satisfied. This inventory is compliance-readiness evidence, not HIPAA, SOC 2, or GDPR certification.

| ID | Feature/value | Implemented controls | Acceptance evidence | Remaining release work | Status |
|---|---|---|---|---|---|
| M18-F01 | Inventory list/create/update/restock | Tenant/branch RLS; database-enforced role and active-membership authorization; immutable keyed creation receipt; high-entropy idempotency key; writer-epoch fence; optimistic version; bounded inputs; audit events | Fresh migration; real concurrent create/update integration tests; cross-branch/role/inactive-user tests; direct `app_rls` DML denial; frontend truth tests | Execute the per-branch production cutover runbook and retain operator evidence | VERIFIED LOCALLY / CUTOVER REQUIRED |
| M18-F02 | Expiry and low-stock presentation | Date semantics preserved; manager-only reorder policy; positive restock delta; zero-denominator safe display; no fabricated AI label; source failure renders unavailable | Inventory frontend truth suite | Product-owner validation of threshold policy and production browser matrix | PARTIAL |
| M18-F03 | Partner report lifecycle | Existing tenant-scoped routes and audit path | No new end-to-end M18 partner-report acceptance evidence in this remediation | PHI minimization review, role/branch matrix, create/review/browser tests | PARTIAL |
| M18-F04 | Tenant integration registry/readiness | One canonical runtime configuration contract; configured/contacted/verified/operational states separated; credential values never returned; exact configuration fingerprint remains server-side | Canonical readiness unit tests and frontend truth tests | Tenant-managed provider CRUD, encrypted tenant credential vault, key rotation, and provider-specific secret validation | PARTIAL |
| M18-F05 | Integration checks and run logs | Minimized allowlisted JSON at application and database boundaries; controlled provider/operation/status values; RLS; no direct public summaries; Stripe-only live probe; configuration-only checks are labelled as such | Fresh migration; historical scalar/array minimization; boundary verifier; readiness and UI tests | Live/sandbox provider matrix with approved non-PHI fixtures; evidence retention policy approval | PARTIAL |
| M18-F06 | Failure/retry contract | Safe error codes; no raw provider errors in public response; fingerprint-bound freshness prevents stale success from appearing operational | Focused error/readiness tests | Generic idempotent job queue, bounded retry/backoff, circuit breaker, dead-letter queue, replay authorization, and recovery drills | NOT COMPLETE |

The product must not be represented as fully production-ready on M18 until every **PARTIAL** or **NOT COMPLETE** item above has explicit acceptance evidence.
