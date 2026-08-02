# M18 Inventory, Partner Reports and Tenant Integrations — Remediation Evidence

Date: 2026-08-02

Authoritative base: `ce89fedb36e71f73e3112b52577cbeab523e4847`

Scope: inventory correctness/governance, provider-readiness truth, run-log disclosure controls, and preservation of accepted partner-report/RLS behavior. No live provider was contacted and no regulatory certification is claimed.

| Area | Implemented control | Evidence | Result |
|---|---|---|---|
| Inventory create | Minimum 32-character idempotency key; dedicated JWT-independent v3 HMAC receipt; bounded dedicated- and legacy-secret compatibility rings; secret-independent advisory lock plus durable unique lock digest; exactly-one compatibility upgrade with atomic audit; multi-match state fails closed without mutation | `endpointAuthorization.integration.test.ts` | PASS, including replay, v2 upgrade, JWT rotation, dedicated-secret rotation race, collision preservation, conflict and audit assertions |
| Inventory mutation | Branch scope, separate `inventory:write`/`inventory:manage`, strict bounded payloads, optimistic concurrency, atomic change/audit | `endpointAuthorization.integration.test.ts` | PASS |
| Expiry/UI truth | Date-only expiry derived by server in the branch IANA timezone; deterministic thresholds; no AI/supplier-order/currency claims; loading/error/empty truth; governed modal focus trap, Escape, inert background and focus restoration | Endpoint integration test + `inventoryIntegrationReadiness.unit.test.ts` | PASS |
| Provider readiness | A disconnected or mode-mismatched payment row cannot produce configured/healthy; health requires a fresh explicit probe bound to provider, mode and a fingerprint of current configuration; the credential-derived fingerprint remains internal and is absent from integration, overview and test responses | Endpoint integration test + focused unit contracts | PASS |
| Provider history privacy | Generic, insurance and finance history return operational metadata only; raw request/response summaries and error strings are never returned | `endpointAuthorization.integration.test.ts` | PASS |
| Accepted clinical/partner-report baseline | Existing governed clinical reviewer and clinical truth/hardening behavior preserved | Combined disposable-database integration run | PASS |
| Partner-report migration lifecycle | Provenance-blocked deploy, branch-scoped atomic audit, and `app_rls` adversarial paths | Verifier executed in a secret-free sibling Node container sharing only the disposable PostgreSQL network namespace | PASS |
| Database isolation | Fresh migration deployment; exact catalog classification; runtime principal; behavioral cross-tenant matrix | Disposable PostgreSQL only | PASS: 116 migrations; catalog `147/1/135/12/558`, enabled/forced `135/135`; runtime `app_rls` non-superuser/non-bypass; 1085 behavioral assertions |
| Schema integrity | Prisma schema validation and drift guard | Disposable PostgreSQL only | PASS: schema valid; only 122 migration-owned composite FKs and 135 migration-owned indexes differ |

Executed test totals:

- Focused unit/env contracts: 28/28 passed.
- Follow-up endpoint/unit/env security run: 70/70 passed (including final endpoint-only 42/42 rerun).
- Endpoint authorization + clinical truth/hardening: 58/58 passed.
- RLS behavioral coverage: 1085/1085 passed.
- API typecheck, ESLint, production build, schema validation and diff hygiene: passed.

Residual release gates:

- Independent consultant acceptance remains outside this implementation commit.
- Browser/assistive-technology acceptance for the inventory dialog is still required.
- Generic integration configuration CRUD, encrypted tenant-managed secrets, queue retry/dead-letter/circuit-breaker evidence, and each real provider’s sandbox/live acceptance matrix are not implemented or claimed here.
- Provider configuration checks are not connectivity proofs. Only the explicit Stripe probe contacts a provider, and no such call was made during this remediation.

Idempotency-key security assessment:

- The former unkeyed v2 SHA-256 receipt was not acceptable for the previously allowed eight-character minimum: SHA-256 does not compensate for a guessable input, so a database reader could perform an offline dictionary attack against likely keys.
- New receipts therefore use HMAC-SHA-256 with `INVENTORY_IDEMPOTENCY_SECRET`, a dedicated secret that is never derived from or coupled to JWT signing. Pilot and enterprise profiles fail environment validation without it; demo inventory creation fails closed when it is absent.
- A bounded `INVENTORY_IDEMPOTENCY_PREVIOUS_SECRETS` ring supports governed rotation. The secret-independent lock digest is persisted only as an internal uniqueness/correlation value and is never returned. New keys require at least 32 allowed characters; clients should generate UUID/random values with at least 128 bits of entropy.
- Existing v2 and historical JWT-HMAC receipts remain lookup-only compatibility evidence and are atomically upgraded to v3 on an unambiguous replay.
