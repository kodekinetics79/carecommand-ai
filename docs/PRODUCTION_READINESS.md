# Production Readiness — CareCommand AI

Tracking the move from local engineering release-candidate posture to a
production-operated service. Status as of the 2026-07-31 local candidate.

<!-- CURRENT_RELEASE_EVIDENCE date=2026-07-31; evidence_status=REGENERATION_REQUIRED; binding=tested_tree_sha256_in_machine_manifest; migrations=88; application_tables=139; metadata_tables=1; protected=131; exemptions=8; rls_enabled=131; rls_forced=131; policies=544; direct_adapters=130; function_only=1; behavior=1052; tenant_fks=123; indexes=154; prisma_diff_indexes=137; test_files=118; tests=2165; prod_vulnerabilities=0; signed_packages=624; attestations=209 -->

Current release truth: release evidence regeneration is required for the current tested
tree, so local and supervised-pilot release decisions are NO-GO. The preserved execution
is bound to the tested-tree content hash in the machine manifest. No deployment or remote
push was performed in this work scope; that is an operational statement, not a conclusion
derived from Git refs. Real PHI and unattended autonomy remain NO-GO.

Legend: ✅ done · 🟡 in progress · ⬜ todo

## Phase 1 — Trust & isolation (the non-negotiables)
- ✅ CI runs typecheck + lint + **tests** + build on every push/PR (Postgres + Redis services).
- ✅ CI **secret scanning** (gitleaks, blocking) + **dependency audit** (`npm audit --audit-level=high --omit=dev`, **blocking** — production tree at 0 high+ after pinning the dev-only `hono`/`@hono/node-server` transitive via `overrides`).
- ✅ Legacy production/demo seed removed. `npm run db:seed` now accepts only an explicitly confirmed disposable test database and a deterministic synthetic profile.
- ✅ Production legacy platform token is disabled by default. `PLATFORM_API_TOKEN`
  is accepted in production only when the explicit break-glass flag
  `PLATFORM_LEGACY_TOKEN_ENABLED=true` is set; prefer PlatformUser login +
  platform JWT. Proof: `server/test/platformLegacyToken.test.ts`.
- ✅ **RLS / DB-level tenant isolation (local engineering):** 131/131 protected tenant/PHI tables have ENABLE + FORCE RLS; the current catalog has 544 policies and eight documented global/shared exemptions. `app_rls` is non-superuser, has no `BYPASSRLS`, owns no protected tables, and has no platform-table privileges. The restricted-role harness proves 1,052 behaviors through 130 direct adapters and one function-only protected-table contract, including connection-pool cleanup and callback tenant binding. Platform control data uses the separate least-privilege `app_platform` client/role. Evidence: `docs/security/RLS_COVERAGE_MATRIX.md`, `RLS_BEHAVIORAL_EVIDENCE.md`, and `PLATFORM_DATABASE_PLANE.md`.
  - **Production cutover check:** the deployed `DATABASE_URL` must authenticate as `app_rls`, `PLATFORM_DATABASE_URL` as `app_platform`, and migrations as the distinct schema owner. Re-run catalog/behavior probes against the deployed topology before handling PHI; local proof is not deployed evidence.
- 🟡 **Observability**: backend foundation shipped — **PHI-safe structured logging** (`server/config/logger.ts`: pino `redact` for auth/cookie/token/webhook-signature paths, used app-wide) and a **vendor-neutral error-capture seam** (`server/lib/observability.ts`): the HTTP error handler captures every **5xx with id-only context** (requestId/route/method/tenantId/userId/statusCode — never bodies/PHI) as a structured `event:'exception'` log and forwards to a registered reporter. **Sentry is a ~6-line boot wiring** (`setErrorReporter` + `@sentry/node`, gated by `SENTRY_DSN`) documented in the module — no premature dependency. Proven by `server/test/observability.test.ts` (redaction, capture, reporter forwarding/throw-safety, 5xx-vs-4xx routing). *Remaining:* install + wire Sentry for real, frontend error reporting, uptime + error-rate alerting.
- ⬜ **Secrets**: rotate the values shared in chat (Neon/Redis/Retell + JWT/encryption); confirm all are Vercel-encrypted env, none in git.

## Phase 2 — Reliability
- 🟡 **Background workers** — a **unified worker runtime** (`server/workers/index.ts`, `npm run worker:start`) now drains **all three** queues in one always-on process (autopilot execution, campaign scheduler, compliance maintenance) and registers every repeatable schedule idempotently, with a `QUEUES_ENABLED` guard, graceful shutdown, and worker faults routed to `captureException`. Previously `worker:start` booted autopilot + compliance but **not** campaign, so the campaign queue had no consumer. Proven by `server/test/worker.integration.test.ts` — enqueues an APPROVED autopilot action and asserts the worker executes it (status → EXECUTED + audit) against real Redis + Postgres. *Remaining:* deploy this process to a small always-on host (Render/Fly/Railway) next to the serverless API; the API/Vercel deploy does not host it.
- ⬜ Neon **pooled** runtime URL + connection-limit review; migration safety (no destructive auto-migrate).
- 🟡 Automated **backups** + restore drill; rate-limit tuning under load.
  Runbook added: [docs/BACKUP_RESTORE_ROLLBACK_RUNBOOK.md](/Users/zackkhan/carecommand-ai/docs/BACKUP_RESTORE_ROLLBACK_RUNBOOK.md).
  The runbook still needs execution against the actual pilot hosting stack.

## Phase 3 — Real integrations (config-gated; `mock` stays the safe default)
- ✅ **Deployment profile gates** — mock integrations can no longer masquerade as
  a validation environment. `DEPLOYMENT_PROFILE` (`demo`|`pilot`|`enterprise`,
  default `demo`; independent of `NODE_ENV` so the E2E harness keeps booting)
  activates a boot-time gate in `server/config/env.ts`: under `pilot`/`enterprise`,
  any of `PAYMENT_PROVIDER`/`INSURANCE_PROVIDER`/`AI_PROVIDER` still `mock` fails
  boot unless explicitly acknowledged via `ALLOWED_MOCK_INTEGRATIONS`
  (comma-separated: `payments,insurance,ai`; unknown tokens always fail boot).
  `enterprise` additionally **never** allows mock payments, acknowledged or not
  (money path). Effective posture is truthfully reported at
  `GET /health/integrations` (provider ids + configured/not_configured flags,
  no secrets). Proof: `server/test/envSchema.test.ts`,
  `server/test/observabilityPillars.test.ts`. Contract:
  [docs/INTEGRATION_MODE_REGISTER.md](/Users/zackkhan/carecommand-ai/docs/INTEGRATION_MODE_REGISTER.md).
- ⬜ **Stripe** live (deposits, RPM billing export — never auto-submit).
- ⬜ **Stedi production** eligibility (sandbox already works).
- ⬜ **Twilio** (SMS/WhatsApp) + email provider + the **Retell** phone number for the receptionist.
- ⬜ Real AI model for the gateway + **DeepL** for translation (MyMemory is the keyless default).

## Phase 4 — Go-to-market
- ⬜ Self-serve **clinic onboarding** + provisioning + Stripe **subscription billing** + entitlement enforcement.
- 🟡 Operator-only **pilot launchpad**: tenant provisioning + checklist + downloadable CSV templates + saved clinic mapping presets + shareable customer status links + CSV preview/commit import for patients, appointments, and insurance, with platform audit trail. Still not self-serve, still not generalized ETL.
  - Pilot handoff checklist: [docs/PILOT_HANDOVER_CHECKLIST.md](/Users/zackkhan/carecommand-ai/docs/PILOT_HANDOVER_CHECKLIST.md)
- 🟡 **Enterprise client validation**: the local synthetic suite is green, but
  client implementation readiness requires the client to run real-data,
  real-scenario acceptance testing with evidence capture and formal go/no-go
  gates. Runbook: [docs/ENTERPRISE_CLIENT_VALIDATION_RUNBOOK.md](/Users/zackkhan/carecommand-ai/docs/ENTERPRISE_CLIENT_VALIDATION_RUNBOOK.md)
- ⬜ **HIPAA posture**: vendor **BAAs** (Neon, Retell, Twilio, Stedi, AI provider), encryption review, audit-log retention policy, formal security/privacy review.

## Cross-cutting
- 🟡 **Backend-enforcement test coverage** (proves rules can't be bypassed by direct API calls):
  - ✅ `server/test/security.integration.test.ts` — unauthenticated → 401, forged token → 401, **RBAC** (PROVIDER cannot create patient → 403, ADMIN → 201), **tenant isolation** (tenant A cannot read tenant B by id → 404, nor via list), suspended tenant → 403.
  - ✅ `server/test/rls.test.ts` — DB-level isolation (see Phase 1).
- 🟡 **Permission/action RBAC (enforced + tenant-customisable)** — `server/lib/permissions.ts` adds an action-level layer (`resource:action` grants) on top of the coarse `UserRole` enum. `requirePermission()` enforces server-side (403 `insufficient_permission`); `ROLE_PERMISSIONS` is the fail-safe default matrix, calibrated to reproduce the prior `requireRoles(...)` membership. A tenant can OVERRIDE a role's grant set via `RoleDefinition.permissions` (nullable JSON; null → defaults), which makes the per-tenant role editor a real control rather than a cosmetic catalogue. **Wired on:** patient mutations (`patient:write`), settings writes (`settings:write`), tenant-admin surface (`admin:manage`). **Remaining (wave work):** the other ~60 `requireRoles(...)` sites still gate by role label — migrate per module to `requirePermission` as each is touched.
  - **Proof (CI-gated):** `server/test/rbac.permissions.test.ts` — default matrix enforced (FRONT_DESK/ADMIN 201, PROVIDER 403 on patient create); a tenant **override grants** `patient:write` to PROVIDER (now 201); an override **revokes** it from FRONT_DESK (now 403); overrides are **tenant-scoped** (grant in A does not leak to B); `settings:write` and `admin:manage` enforced.
  - **Migration:** `20260629000000_role_definition_permissions` adds nullable `RoleDefinition.permissions` (JSONB). Additive/backward-compatible. Rollback: `ALTER TABLE "RoleDefinition" DROP COLUMN "permissions";`.
  - 🟡 Money paths: ✅ `server/test/payments.integration.test.ts` — **Stripe webhook signature verification** (invalid sig → 400, nothing collected), **idempotency** on the Stripe event id (redelivery → `duplicate:true`, no second `paymentTransaction`), verified success → `collected` + transaction + `payment.succeeded` audit, unmatched event acknowledged (200), **tokenized public checkout** is patient-safe (no tenant/PHI ids leaked; 404 on unknown token), and authed payment routes require auth (401). Eligibility has authed coverage in `connectedCare.integration.test.ts`. ⬜ still: booking/no-show money flows, mobile/loading/error UI states, large-dataset pagination.
- ⬜ Expand test coverage on the money paths (payments, eligibility, booking, RLS).
- ✅ **Synthetic module coverage** — deterministic FUNCTIONAL, PILOT, and EDGE profiles replace the retired shared demo tenant. The guarded seeder refuses production, unsafe names, non-empty targets, and missing exact confirmation.
- 🟡 Performance/abuse-hardening: ✅ explicit request **`bodyLimit` (1 MiB)** caps oversized payloads (memory-exhaustion defense), and list pagination is **bounded** (cursor + `limit` max 100). Proven by `server/test/hardening.test.ts` — oversized body → 413; `limit=99999` → 400; a 30-row dataset walks in stable, non-overlapping pages covering every row exactly once. ⬜ still: serverless cold-start budget; bundle size (index chunk ~533 KB); key DB index review.
- 🟡 Runbooks: incident, rollback, on-call, data-subject requests.
  Added operational runbooks for enterprise validation:
  [backup/restore/rollback](/Users/zackkhan/carecommand-ai/docs/BACKUP_RESTORE_ROLLBACK_RUNBOOK.md),
  [incident and integration failure](/Users/zackkhan/carecommand-ai/docs/INCIDENT_AND_INTEGRATION_FAILURE_RUNBOOK.md),
  and client-run validation in [docs/ENTERPRISE_CLIENT_VALIDATION_RUNBOOK.md](/Users/zackkhan/carecommand-ai/docs/ENTERPRISE_CLIENT_VALIDATION_RUNBOOK.md).
  These are documented gates until executed in the deployed environment.
