# Governance Module — Hardening Cycle

Tracking document for the feature-by-feature hardening of the Governance module
(Compliance Readiness, Control Plane, Integrations, Subscription, Settings) to a
standard fit for independent customer pilot testing.

## Cycle protocol

Each feature passes through the full loop before the next is started:

1. **SDET audit** — evidence-based, file:line, severity-tagged. No opinions.
2. **Consultant verdict** — is this at/above the standard competitors ship? Where is the edge?
3. **CTO decision** — what we do, explicitly scoped.
4. **Design + build** — implementation against the decision.
5. **CTO review** — of the actual diff.
6. **SDET re-audit** — approve, or return with required changes.
7. **Sign-off** → next feature.

## Status legend
`AUDIT` → `VERDICT` → `DECIDED` → `BUILDING` → `REVIEW` → `RETEST` → `SIGNED OFF`

---

## Cycle 0 — Module-wide audit (in progress)

Six SDET auditors (Compliance, Control Plane, Integrations, Subscription,
Settings/RBAC, cross-surface consistency) and three consultants (compliance/trust
benchmark, admin/billing/identity bar, UX & journey) are running.

### CTO baseline findings (verified personally, ahead of the audit)

These were derived independently from the code and reconciled against the
2026-08-29 production screenshots of tenant `harley-street-medical`.

#### G-001 · P0 · Compliance readiness scores are constants of a seed file

`server/modules/compliance/baseline.ts:15-32` seeds 12 control categories with
hand-written statuses, applied identically to all 3 frameworks, plus 4 extra
`IMPLEMENTED` controls on `internal_baseline` only. `server/modules/compliance/center.ts:100-114`
scores them with `STATUS_WEIGHT` (IMPLEMENTED 1, IN_PROGRESS 0.5, NOT_IMPLEMENTED 0).

The seed yields, for every tenant, forever:

| Framework | Sum | Controls | Score |
|---|---|---|---|
| SOC 2 Readiness | 5.0 | 12 | **42%** |
| HIPAA Alignment | 5.0 | 12 | **42%** |
| Internal Baseline | 9.0 | 16 | **56%** |
| Overall (equal weights) | — | — | **47%** |

Production shows exactly 42 / 42 / 56 / 47. Derived counts match too:
`notImplementedControls` = 4 × 3 = **12** (production: 12);
`missingEvidenceCount` = 40 controls with zero evidence links = **40** (production: 40).

**Every headline number on the Compliance Center is a deterministic constant of
the seed script.** It carries no tenant-specific signal. A clinic that enables
MFA, verifies a backup, and closes every risk still reads 47%. The score cannot
move in response to reality.

Aggravating: the *posture panel directly below* those scores IS real — it reads
`TenantSecurityPolicy.requireMfa`, counts users with `mfaEnabled`, and reads the
latest `BackupVerification` row (`center.ts:137-150`). Real signals sit underneath
fabricated headline scores, and the two contradict each other on screen.

#### G-002 · P0 · Control Plane "100%" is structurally incapable of failing

`server/modules/control-plane/routes.ts:462-485` scores 8 checks; inputs at `:537-544`:

| Check | Expression | Defect |
|---|---|---|
| `auth` | `JWT_SECRET && JWT_REFRESH_SECRET` | — |
| `secrets` | `JWT_SECRET && JWT_REFRESH_SECRET` | **identical to `auth`** — one fact counted twice |
| `https` | `NODE_ENV === 'production'` | **does not test TLS at all** |
| `integrations` | `live + sandbox + mock > 0` | **mock counts as a pass** |
| `insurance` | any row with `category === 'Insurance'` | passes on an unconfigured mock provider |
| `payments` | `paymentRows.length > 0` | passes on a mock rail |
| `rbac` | `true` | **hardcoded literal** |
| `audit` | `auditCount > 0` | one row passes |

For any deployed tenant this returns 100%. It is rendered as "Control checks 100%"
directly beside "Payment rails: **mock**" and "Insurance rails: **mock**".

#### G-003 · P0 · Unenforced plan limits (revenue leakage + false written claim)

`server/modules/subscriptions/catalog.ts:41,45,50` define `multi_location` limits
(Growth 2, Command 5, Enterprise unlimited) and `:67` sells an `extra_location`
add-on that increments the limit (`server/lib/entitlements.ts:35-41`).
**Nothing anywhere reads that limit.** Only `voice_minutes` has real metering
(`server/modules/receptionist/routes.ts:2163`).

`src/pages/Subscription.tsx` tells the customer in writing: *"Feature access is
enforced by the backend, not just the UI."* For limits, that is false. The
"Usage limited" legend state is unreachable for every feature.

#### G-004 · P1 · Entitlement guard coverage gaps

`requireFeature` is genuinely enforced at 19 sites — the binary on/off claim is
substantially TRUE. But 6 of 15 feature keys have no guard: `basic_reports`,
`advanced_reports`, `staff_kpis`, `multi_location`, `api_access`, `custom_integrations`.

#### G-005 · P1 · Two parallel authorization systems

`requirePermission` is used at 68 sites across 15 modules. `control-plane` and
`subscriptions` instead use raw `requireRoles('OWNER','ADMIN')`
(`control-plane/routes.ts:17`, `subscriptions/routes.ts:8`). These are guarded —
not an open door — but tenant-configured custom roles (`RoleDefinition.permissions`)
are **silently bypassed on the two most sensitive admin surfaces**.

### Root cause

> **The Governance module scores itself with numbers that are not derived from
> the system it governs.**

Compliance reports seed constants. Control Plane reports rigged checks. Both sit
directly on top of real signals — MFA policy, backup verification, integration
health, RLS status — that they decline to read. This single defect class explains
the cross-surface contradictions a customer can see on screen today.

---

## Feature ledger

| # | Feature | Status | Notes |
|---|---|---|---|
| 1 | Truthful posture engine (G-001, G-002) | AUDIT | Root-cause fix; blocks pilot |
| 2 | Entitlement limits + metering (G-003, G-004) | AUDIT | Revenue integrity |
| 3 | Unified authorization (G-005) | AUDIT | Security architecture |
| 4 | Integrations: connect flow | AUDIT | Awaiting audit |
| 5 | Settings: security policy control | AUDIT | Awaiting audit |
| 6 | Compliance: evidence & control lifecycle | AUDIT | Awaiting audit |
| 7 | IA / navigation consolidation | AUDIT | Awaiting UX verdict |

---

## Cycle 0 — Audit results (2 of 6 SDET reports in)

### Compliance Readiness Center — confirmed

Independently reproduced the 42/42/56/47 derivation from source. Additional
findings beyond the CTO baseline:

- **G-006 · P0 · SOC 2 and HIPAA are mathematically incapable of differing.**
  `baseline.ts:49-61` clones the *same 12 categories with the same 12 statuses*
  into all three frameworks. SOC 2 42% and HIPAA 42% are not a coincidence — they
  are the same rows counted twice. There is **no SOC 2 Trust Services Criterion
  reference (CC1.1, CC6.1…) and no HIPAA §164 citation anywhere in the repo**. An
  auditor cannot map one row to one criterion.
- **G-007 · P0 · "Missing Evidence: 40" is unfixable through the product.**
  `POST /evidence` accepts `controlIds` (`center.ts:208,224-226`) but
  `EvidenceForm.save` never sends them (`ComplianceCenter.tsx:371-378`). There is
  no UI anywhere to link evidence to a control. The number can only ever go up.
- **G-008 · P0 · The score can be gamed to 100% with no record.**
  `center.ts:102` drops `NOT_APPLICABLE` from the denominator. Any writer can set
  it from a dropdown (`ComplianceCenter.tsx:274-276`) with no justification, no
  approver, no evidence. `ComplianceException` (`schema.prisma:2439`) exists for
  exactly this purpose and is **never referenced by any code**.
- **G-009 · P1 · Dead tables and orphaned APIs.** `CompliancePolicy` and
  `ComplianceException`: zero references anywhere. `ComplianceTask`: written by
  jobs (`jobs.ts:102,167`), never read by any API or UI — tasks are created into a
  void. `/access-reviews` (3 endpoints, `center.ts:621-657`): no UI. `PATCH /evidence/:id`
  and `PATCH /vendors/:id`: client wrappers exist, zero callers.
- **G-010 · P1 · Vendor review job cannot fire.** `nextReviewAt` is absent from
  `VendorForm` (`ComplianceCenter.tsx:541-546`), so no vendor created through the
  product can ever match `runVendorReviewReminder`'s filter (`jobs.ts:161`).
- **G-011 · P1 · Evidence is permanently PENDING.** No approve/reject UI exists.
- **G-012 · P1 · The UI *understates* its own security.** `ComplianceCenter.tsx:160-161`
  shows an amber "app scoping active / RLS rollout in progress" badge, and
  `center.ts:20-21` says the tables "are not RLS-enabled yet". Both are **stale**:
  migration `20260730120000_complete_rls_isolation:312-343` enables and FORCEs RLS
  on every table with a `tenantId`, which is all 16 compliance models. Wrong in the
  safe direction, but wrong on a compliance screen.
- **G-013 · P1 · `/reports/deployment-history` is broken in production.**
  `center.ts:466` queries `_prisma_migrations`; that migration `:12` executes
  `REVOKE ALL ON TABLE "_prisma_migrations" FROM app_rls` with no re-grant.
- **G-014 · P1 · The compliance worker is not running in production.** Backup shows
  "No verified run" though `runBackupPlaceholder` inserts daily; no
  `compliance.readiness.recalculated` audit events exist. Schedule is defined
  (`workers/queues.ts:137`) but not executing. Root cause unverified.
- **G-015 · P2 · `/consent-summary` has no authz preHandler** (`routes.ts:40`) and
  sits outside the entitlement gate — any role can read tenant-wide consent rates.
- **G-016 · P0 · No test covers the score, RBAC, or tenant isolation.** The only
  compliance-center test greps the TSX for disclaimer strings
  (`regulatedContent.unit.test.ts:113-125`). The two `.verify.ts` files hold the
  valuable assertions but are in no test glob and run in no CI step.

**Credit where due:** tenant scoping is clean on all 30 endpoints, RLS covers every
compliance table, the anti-fabrication discipline in job placeholders is real
(`jobs.ts:124-135` refuses to claim a verified backup), and the Security Policy tab
is a genuinely complete product — enabling MFA revokes all refresh tokens
(`center.ts:513-518`).

### Integrations — confirmed

**There are three separate, non-communicating integration systems.**

| System | Catalog | Credential entry | Seen at |
|---|---|---|---|
| A — "Integrations" | 19 literals, `operations/routes.ts:51-218` | **none — no create endpoint exists** | `/integrations`, `/settings` |
| B — "Integration Setup" | 9 defs, `lib/connectedCare/catalog.ts:16-53` | real form, AES-256-GCM | `/integration-setup` |
| C — Control Plane | a *third* list of 17, `control-plane/routes.ts:83-100` | n/a | `/control-plane` |

- **G-017 · P0 · "Test connection" contacts no provider and forges a timestamp.**
  `operations/routes.ts:833-894` re-reads env vars and DB rows, writes an
  `IntegrationRunLog`, and unconditionally sets `Integration.lastSyncAt = new Date()`
  (`:860-865`) — with no `fetch`, no adapter, no provider SDK, and regardless of
  whether the provider is configured. Settings then renders that as
  **"Synced 19/06/2026"** (`Settings.tsx:641`). Nothing synced. Someone clicked a button.
- **G-018 · P0 · Captured credentials are encrypted and never used.** The one working
  form writes `InsuranceProvider.encryptedConfig`, but **`decryptSecret` has zero
  call sites against `encryptedConfig`** — all five are MFA secrets. Live capability
  reads `env.STEDI_API_KEY` instead (`insurance/routes.ts:29-34`). An owner can enter
  a valid production key, see it saved, see "Active", and the system will never use it.
- **G-019 · P0 · No UI path connects any of the 19 catalog providers.** No endpoint
  in the repo creates an `Integration` row. 10 of 19 providers are hardcoded
  unconfigurable (`operations:409-414`); 13 of 19 move only by redeploying with new
  env vars. *"Setup required — your administrator must finish connecting this
  provider"* is a dead end shown **to the administrator**.
- **G-020 · P0 · "healthy" means "a string is non-empty in `process.env`"**
  (`operations:372-408`). No probe is ever made. The adjacent "Status definitions"
  panel claims "the latest recorded production connection check succeeded"
  (`Integrations.tsx:262-264`) — no such check exists.
- **G-021 · P0 · The 0/17 vs 3-configured contradiction is a key typo.** Control
  plane uses `whatsapp_business` (`:95`); operations uses `whatsapp-business`
  (`:53`). Plus divergent Stripe predicates and `retell` missing from the
  control-plane catalog entirely.
- **G-022 · P1 · Genuine duplicate.** `whatsapp-business` (`:52-60`) and `whatsapp`
  (`:160-168`) render side by side in contradictory states.
- **G-023 · P1 · 12 catalog entries ship the literal word "placeholder" to
  customers**; the Control Plane overwrites that honesty with a generated
  `"${name} readiness and health"` string (`control-plane:252`).
- **G-024 · P1 · `GET /v1/integrations` returns the raw plaintext `config` column**
  (`operations:812`, unencrypted per `schema.prisma:860`).
- **G-025 · P1 · `AUTH_ENCRYPTION_KEY` falls back to `JWT_SECRET`**
  (`security.ts:72`) — a JWT rotation silently bricks every stored credential.

**Credit where due:** authz and tenant isolation on the integration endpoints are
clean, env var *names* are never disclosed to tenants (only a count), and secrets
are correctly absent from every API projection.

### Control Plane — confirmed

- **G-026 · P0 · The score is pinned at 100% by construction.** Check-by-check
  reachability analysis of `routes.ts:464-485` + `:536-545`: `auth` and `secrets`
  are the *same expression* and neither can be false (`config/env.ts:98-99` requires
  both ≥32 chars to boot); `integrations` sums over a 17-entry literal so it is
  **always 17**; `insurance` `.some(category==='Insurance')` over that same literal
  is **always 1**; `payments` is `paymentProviders.length` = **always 5**; `rbac` is
  literal `true`; `audit` passes on one login. **The only reachable non-100% value
  is 88%, in non-production, from a `NODE_ENV` string compare.**
  Its own subtitle (`ControlPlane.tsx:473`) claims the score covers
  "tenant-isolation checks" — there is no such check in the set.
- **G-027 · P1 · 11 hardcoded posture booleans rendered as a Yes/No control grid**
  (`routes.ts:549-562` → `ControlPlane.tsx:1066-1082`). Includes
  `accessTokenTtlMinutes: 15`, stale against a real tenant-driven 5–1440 min TTL
  (`auth/routes.ts:156,501`).
- **G-028 · P1 · Capability flags literal `true` for adapter-less providers.**
  `paymentLinksSupported/depositsSupported/copayCollectionSupported: true`
  (`routes.ts:400-403`) returned for all 5 payment providers including PayPal and
  Clover — contradicted by the module's own honesty gate at `:1338-1341`. Same
  pattern for insurance workflow badges (`:340`).
- **G-029 · P1 · Mislabelled metrics.** "Integrations" column = count of *log rows*
  (`:918`); "Security alerts" column = *revenue-protection* alerts (`:919`) while a
  tile with the identical label on the same tab shows a different number (`:634`);
  "Error rate" = share of patients legitimately *not covered* (`:335`); audit
  "Result" badge = substring match on the action name (`:982`).
- **G-030 · P1 · Password reset is implemented, tested, and unreachable.**
  `routes.ts:779` works and has tests (`passwordRecovery.integration.test.ts:68`);
  zero references in the UI. There is no other recovery path in the product — a
  clinic user who forgets their password cannot be recovered from the admin console.
- **G-031 · P1 · Audit filters are exact-match behind free-text inputs.**
  `{ resource: query.module }` / `{ action: query.action }` (`:958-959`) — typing
  "login" never matches `auth.login.success`; the user gets a silent empty state.
  No pagination anywhere (fixed limit 50). `result` param parsed and never applied.
- **G-032 · P1 · Zero authorization tests on all 28 admin routes.**
  `endpointAuthorization.integration.test.ts` contains no control-plane entry. The
  e2e only asserts *nav link visibility*, not server 403s.
- **G-033 · P1 · Two integration catalogs with mismatched keys.** Beyond the
  WhatsApp typo: `twilio`/`twilio_sms`, `sendgrid`/`sendgrid_smtp`, `meta`/`facebook_meta`,
  and `retell` absent entirely. A row saved by `PATCH /v1/integrations/:id` under an
  operations-style key is structurally invisible to the Control Plane.

**Credit where due:** all 28 routes are guarded, tenant scoping is clean across every
handler, the *test buttons* are genuinely honest and well-engineered (a real
`fetch` to `api.stripe.com/v1/balance` with a 6s abort at `:1150-1176`, and explicit
refusal to synthesize a 271 or a payment link when unconfigured), and
`moneyIntegrity.integration.test.ts:88-140` pins exactly that honesty. The
disclaimer banner is pinned by a test.

### CTO adjudication — auditors in conflict on RLS

The Control Plane auditor raised as P0 that `tenantIsolationEnabled: true` is shown
while RLS is disabled, citing `20260721160000_defer_phi_rls_pending_runtime_context:28-29`.
**This is wrong and I am overruling it.** That migration was superseded nine days
later: `20260730120000_complete_rls_isolation:312-343` dynamically `ENABLE`s and
`FORCE`s RLS on *every* `public` table possessing a `tenantId` column, dropping
prior policies first and creating per-command policies (with `AuditEvent`
deliberately excluded from UPDATE/DELETE to preserve append-only).

- `tenantIsolationEnabled: true` is **substantively TRUE**. The defect is that it is
  asserted rather than probed → **downgraded P0 → P1**, folded into G-027.
- This *confirms* G-012: the Compliance Center's amber "RLS rollout in progress"
  badge and the stale code comments understate a control that is actually in place.

Lesson recorded for the cycle: a migration-state claim must be adjudicated against
the **latest** migration touching the object, never the first one found.

### Subscription & entitlements — confirmed

**Two corrections to the CTO baseline (G-004):**
1. Enforcement coverage was *understated*. The 19 `requireFeature` call sites are
   mostly plugin-wide `addHook` gates, covering **~191 routes** across 11 modules.
   The machinery is genuinely good.
2. Unenforced keys are **7, not 6** — `revenue_protection` must be added. I had
   assumed `revenue-protection.ts` gated on it; it gates on `payments_deposits` and
   `insurance_eligibility` instead. `Sidebar.tsx:28` padlocks the nav on
   `revenue_protection` while all 14 revenue routes stay open, and
   `Sidebar.tsx:15-16` claims "backend still enforces access regardless of the UI."

- **G-034 · P0 · `multi_location` confirmed unenforced at the write path.**
  `POST /v1/branches` (`branches/routes.ts:37-44`) has `requireRoles('OWNER','ADMIN')`
  and no feature gate, no count check. A Starter tenant showing a red padlock can
  create unlimited locations.
- **G-035 · P0 · `api_access` and `custom_integrations` are sold with no product.**
  No `ApiKey`/`ApiToken` model exists in the schema; no key-management route or page
  exists. Enterprise sees "API Access — Included" for a capability with no surface.
- **G-036 · P0 · Trials never expire.** `trialEndsAt` is written at provisioning
  (`tenantProvisioning.ts:69-73`) and read by **no scheduler, worker, or job**. In
  the dev DB, 12 tenants are past `trialEndsAt`, still `TRIAL`, still fully
  entitled. A trial grants access forever absent human intervention.
- **G-037 · P0 · `PAST_DUE` grants full access indefinitely.** `catalog.ts:73-74`
  comments "past_due keeps a grace window" — there is no window.
  `TenantBilling.gracePeriodDays` is stored and editable but never read by any
  enforcement path, and `paymentStatus` never propagates to `TenantSubscription.status`.
- **G-038 · P0 · There is no subscription billing.** Stripe is `mode:'payment'`
  one-off only (`revenue-protection.ts:917-918`); the webhook handles no
  `customer.subscription.*` or `invoice.*` events; `TenantSubscription` has no
  `stripeCustomerId`/`stripeSubscriptionId`. Plan is a column an operator sets by
  hand, with a literal "Mark payment failed/ok" button in the Platform Console.
- **G-039 · P1 · `recomputeEntitlements` silently reverts platform overrides.**
  `platform_override` rows (`platform/routes.ts:451-453`) are unconditionally
  overwritten by `entitlements.ts:46-52` on any later plan/add-on/status change.
- **G-040 · P1 · Every plan price is NULL** and the only price-bearing endpoint
  (`GET /subscriptions/plans`) has zero callers. No customer ever sees a price.
- **G-041 · P1 · Two of four legend states have never rendered.** Zero
  `TenantFeatureEntitlement` rows have a non-null `limitValue`; zero
  `TenantSubscriptionAddon` rows exist at all. There is no add-on purchase UI —
  `overview.addons` is fetched, typed, and discarded.

**Note:** a real quota system exists (`TenantUsageLimit`, genuinely enforced for
voice minutes at `receptionist/routes.ts:2152-2163`) but is entirely disconnected
from the subscription surface. Its `locations`/`seats`/`devices` keys are seeded and
operator-editable, and enforced nowhere. **The plumbing for limits already exists —
it just isn't wired to the plan.**

**Third independent confirmation of the RLS adjudication:** direct SQL shows
`relrowsecurity=true` AND `relforcerowsecurity=true` on all four subscription
tables. Stale comments at `entitlements.ts:9-10` and `schema.prisma:2611-2612` claim
the opposite, and `subscriptions.verify.ts:93-94` still asserts "no RLS" — that
verify script would now fail.

**Caveat carried from the auditor:** all row-count figures are from the local dev DB,
which accumulates fixtures. Reachability conclusions are corroborated by static
traces; production plan/trial state is UNVERIFIED.

---

## Cycle 1 — SECURITY (jumped the queue)

Two live security defects were found during the audit. Both were fixed ahead of
any feature work, with a regression harness.

### S-001 · P0 · FIXED · Privilege escalation via the role editor

**The defect.** `POST`/`PATCH /v1/settings/roles` were gated on `settings:write`,
which `MANAGER` holds by default (`permissions.ts:123`). Those routes accept a
caller-supplied `permissions[]`, and `sanitizePermissions` validated only that
each string was in the *vocabulary* — never that the caller was *entitled* to it.
A stored `RoleDefinition` override **replaces** the code defaults
(`resolvePermissions`), and `MANAGER` maps to the row named `Branch Manager`.
So any manager could write their own role's row with `['admin:manage']` and hold
full tenant admin on the next request.

The asymmetry proved it was a mistake, not a design: *reading* the permission
catalogue required `admin:manage` (`routes.ts:562`), while *rewriting the
enforcement table* required only `settings:write`.

**The fix.** Two layers:
1. Role mutation (`POST`/`PATCH`/`DELETE /roles`) raised to `admin:manage`.
   Writing a RoleDefinition rewrites the enforcement table; it is an admin act,
   not a settings edit. `DELETE` is included — dropping a narrowed `Admin`
   override silently restores full code defaults.
2. A **privilege ceiling** in `server/lib/permissions.ts`:
   `ungrantablePermissions()` refuses any grant the caller does not itself hold,
   returning `403 privilege_escalation_blocked`. Narrowing stays allowed. This
   holds even if a gate regresses later.

### S-002 · P0 · FIXED · Unauthorized PHI read on the advisory surface

**The defect.** `/v1/advisory/brief` and `/v1/advisory/ask` had **no
authorization whatsoever** — no `requirePermission`, no `requireRoles`, not even
a feature gate; only the blanket `authenticate` hook. `advisory/service.ts:79`
selects named patients with `lifecycleStage`, `churnRisk`, `lifetimeValue`,
`outstandingBalance`, and `lastVisitAt`, joined with revenue, campaign, and staff
data. **Any authenticated user of any role** — front desk, analyst, auditor —
could read tenant-wide named-patient PHI plus revenue intelligence. This is a
HIPAA minimum-necessary violation and required no exploitation; it was simply open.

**The fix.** Both routes now require `patient:read` AND `revenue:read`. That
admits OWNER/ADMIN/MANAGER/BILLING/ANALYST and refuses FRONT_DESK, PROVIDER,
COMPLIANCE_OFFICER, and AUDITOR. `src/lib/access.ts` was updated to match so the
nav stops offering a door the API now closes.

### Harness · `server/test/governanceAuthorization.integration.test.ts` — 10 tests

Covers: the gate is `admin:manage`; the original exploit fails end to end with a
before/after check that no escalation occurred; a narrowed ADMIN cannot exceed
itself; the ceiling applies to PATCH as well as POST; narrowing is still allowed;
advisory admits/refuses by role; and a tenant override that grants both classes
correctly admits an otherwise-refused role.

---

## Cycle 2 — Feature 1: Truthful posture engine (G-001, G-002, G-026)

### What was built

**`server/lib/posture.ts`** — one tenant-scoped signal engine, now the single
source of truth for the Control Plane and Settings. Rules it holds to:

1. No signal returns a literal PASS. Every one reads runtime state.
2. A probe that cannot run yields **UNKNOWN, never PASS** — posture fails
   honest, not open.
3. Every signal names **how** (`runtime_probe` / `db_query` / `config_read`) and
   **when** it was observed, so surfaces can show provenance instead of a tick.
4. Signals are PHI-free.

The two claims that were previously hardcoded are now genuinely probed:
- `tenant_isolation_rls` queries `pg_class` for `relrowsecurity` **and**
  `relforcerowsecurity` across every table carrying a `tenantId`.
- `audit_append_only` queries `pg_trigger` for the trigger on `AuditEvent`.

Scoring doctrine, per the consultant verdict: unknowns are excluded from the
denominator rather than counted as passes; required signals gate `auditReady`
independently of the percentage; and the report exposes counts and a blocker
list so a surface can render "N of M, as of …" instead of a bare number.

### What was removed

`productionReadinessScore()` is **deleted**. Its 8 checks contained a hardcoded
`rbac: true`, counted the same secrets expression twice as `auth` and `secrets`,
tested `NODE_ENV` while calling it `https`, and passed `integrations`/`insurance`/
`payments` on the mere existence of mock catalogue rows. It could not return
anything but 100% in production.

Also corrected: both surfaces reported a hardcoded `accessTokenTtlMinutes: 15`.
They now report the tenant's enforced lifetime, clamped exactly as the auth
module clamps it.

### Harness · `server/test/governancePosture.integration.test.ts` — 9 tests

The load-bearing assertion is not that the score is *right* but that it **can
fail and does move**: a fresh tenant does not score 100%, and the score rises
when the tenant actually verifies a backup and bounds its session. Also pinned:
unknowns never inflate the numerator or the denominator; a failing required
signal blocks audit-readiness at any percentage; isolation and append-only are
`runtime_probe`, never asserted; and **the Control Plane and Settings return
identical signal keys and verdicts for the same tenant** — the cross-surface
contradiction is now structurally impossible.

**Note discovered by the harness:** the engine reads under the request's tenant
context. Called directly with no ambient context every tenant-scoped signal
returns UNKNOWN — correct fail-honest behaviour, and the reason the moving-score
test runs over HTTP.

**Confirmed working during testing:** enabling `requireMfa` mid-test immediately
invalidated the test's own access token. MFA enforcement is real.

### Status

| # | Feature | Status |
|---|---|---|
| S-001 | Role-editor privilege escalation | **SIGNED OFF** — fixed + 10 tests |
| S-002 | Advisory PHI authorization | **SIGNED OFF** — fixed + tests |
| 1 | Truthful posture engine | **BUILT + TESTED** — 9 tests green |
| 2 | Compliance controls bound to signals | NEXT — needs schema migration |
| 3 | Entitlement limits + metering | AUDITED, not started |
| 4 | Integrations connect flow | AUDITED, not started |
| 5 | IA / navigation consolidation | AUDITED, not started |

---

## Cycle 3 — Feature 2: Compliance controls bound to real signals (G-001, G-008)

### The doctrine, implemented

`server/lib/complianceProvenance.ts` decides how each control's status is
*justified*, replacing arithmetic over seed literals:

- **MACHINE_VERIFIED** — the running system can observe the control, so its
  status comes from a live posture signal and the stored claim does not override
  it. Four controls are bound today: `mfa_password_policy → mfa_enforced`,
  `audit_logging → audit_append_only`, `tenant_isolation → tenant_isolation_rls`,
  `backup_recovery → backup_verified`.
- **ATTESTED** — a human claim *with evidence attached*. Counts when IMPLEMENTED.
- **UNSUBSTANTIATED** — a human claim with **no evidence**. Scores **zero**. It is
  not a satisfied control; it is an unsupported assertion.

**Partial credit is gone.** `STATUS_WEIGHT` (`IN_PROGRESS: 0.5`) is deleted from
the codebase — it was the single largest inflation mechanism and the reason an
untouched tenant read 47%. In-progress work is now reported as a separate
`inProgress` count, never as fractional readiness.

Unmeasurable controls (an unrunnable probe) are excluded from the denominator
rather than counted either way.

### The number changes, and that is the point

A freshly-seeded tenant with no evidence now scores **17%**, not 47% — pinned by
test. Two of twelve controls are genuinely satisfied (the two the system can
actually observe passing); eight rest on nothing at all and are reported as
unsubstantiated. That is the honest posture, and it is the number a clinic should
see before they have done any work.

The overall score is also now computed over **every control** rather than as an
average of already-rounded per-framework averages that weighted a 12-control
framework equally with a 16-control one.

### One definition of readiness

`runReadinessRecalc` (the nightly job) previously carried its **own copy** of the
scoring formula. It now uses the same provenance engine, so the recorded score
and the displayed score cannot drift apart.

### Harness · `server/test/complianceProvenance.integration.test.ts` — 10 tests

Pins: an unsubstantiated claim scores zero and the same control with evidence
scores 100; a live signal overrides both a stale IMPLEMENTED claim and a stale
NOT_IMPLEMENTED one; unknown is neither pass nor fail; NOT_APPLICABLE is excluded
without being treated as compliance; there is no partial credit; every binding
names a control key the seed actually creates; the seeded baseline yields 17%
rather than 42/47; and the score rises when the clinic does the work.

### Still open on this surface

- **G-006 (framework duplication) is NOT fixed.** SOC 2 and HIPAA remain the same
  12 cloned control rows, so they still report identical scores — now honestly,
  but still identically. The requirement↔control crosswalk is the next fix and is
  the one an auditor notices in ten seconds.
- Evidence still cannot be linked to a control from any UI (G-007), so
  `unsubstantiated` cannot yet be cleared by a customer. **The scoring is now
  honest before the workflow to improve it exists** — that ordering is deliberate
  (never overstate), but it means Feature 2 must be followed by the evidence
  linking UI before pilot.

### Verification

Full suite: **1325 passed, 2 failed**. Both failures are in
`server/test/pilotImport.test.ts` and reproduce identically on the main tree
without these changes (a 22ms `updatedAt` mismatch and a `platformAuditEvent`
count assertion) — pre-existing shared-database flakes, not regressions.

---

## Cycle 4 — Commercial integrity (G-003, G-034, G-017)

### Plan location limits are now enforced

`resolveLocationAllowance()` in `server/lib/entitlements.ts`, enforced at
`POST /v1/branches` — the only write path that can exceed the limit — inside a
transaction so two concurrent creates cannot both pass the check.

Semantics chosen deliberately: **every tenant may operate one location without
the feature.** `multi_location` governs the second and beyond, so enforcing it
can never strand a single-site clinic. A refusal returns `plan_limit_reached`
naming the limit, the current usage, and the remedy.

This also makes the **Extra Location add-on do something**. It was a purchasable
SKU that incremented a number nothing read.

### A connection check no longer forges a sync

`POST /v1/integrations/:provider/test` no longer writes `lastSyncAt`. It contacts
no provider — it re-reads env vars and DB rows the caller already had — so
advancing a freshness clock from it produced the production screen reading
"Synced 19/06/2026" for a provider that has never synced. The response now
carries `providerContacted: false` and states that it reads stored configuration.
Settings renders "Last activity" instead of "Synced".

### Harness · `server/test/governanceCommercialIntegrity.integration.test.ts` — 7 tests

Pins: a tenant without the feature can still create its first location but not a
second; a Growth-style limit of 2 admits exactly two; raising the limit (what the
add-on does) admits the next one; unlimited is not capped; and testing an
unconfigured provider leaves every freshness timestamp untouched.

---

## Cycle 5 — Making the honesty visible (G-012, G-027 partial)

Backend truth is worthless if the page still renders the old claim. The
Compliance Center's posture panel had three hardcoded badges:

- a green **"append-only"** that would render identically on a database where
  the trigger was never applied;
- an amber **"app scoping active / RLS rollout in progress"** that was stale —
  RLS is enabled and FORCEd on every tenant table;
- an **MFA badge hardcoded `badge-red`**, so a tenant that *had* enforced MFA saw
  the word "enforced" in alarm red forever.

All three now render the live signal via a new `SignalRow`, which shows the
verdict **and how it was reached** — "probed" vs "from records" vs "from
configuration", with the observation time. On a compliance screen, "we probed
the database and found this" is a materially different claim from "we believe
this", and the UI now distinguishes them.

The headline tile shows the denominator (`N of M controls substantiated · K
verified automatically`) instead of a bare percentage, and "Not Implemented
Controls" is replaced by **"Unsubstantiated Controls"** — the actionable number.

### The rival score is renamed and its false subtitle corrected

`productionReadinessScore` → `postureCompleteness`. It measures whether
configuration checks pass; it was never a readiness or launch judgement and the
name invited that reading. The subtitle claimed the score was "calculated from …
tenant-isolation checks" — there was no such check in the set. It now lists what
actually feeds it and states that unverifiable checks are excluded rather than
counted as passing. When required checks fail, the tile turns amber and names
the blockers.

### Harness · `server/test/governanceTruthfulness.unit.test.ts` — 10 tests

A regression guard for the "no hardcoded stuff" rule. Each literal pinned here
was once asserted to a customer without being checked. It fails if any returns:
the rigged scorer or a local `const checks = [...]`; a hardcoded 15-minute
session lifetime on either surface; `tenantIsolationEnabled: true`; the three
compliance posture literals; `STATUS_WEIGHT` / `IN_PROGRESS: 0.5`; a second
definition of the readiness formula; `lastSyncAt: new Date()` in the test
handler; `Synced ${...}` in Settings; a bare `status: 'pass'` in the posture
engine; and it asserts the branch write path reads the location allowance.

### Known remaining on this surface — NOT fixed

**G-027 · `rbacEnabled: true` and the rest of the posture grid.**
`control-plane/routes.ts:543` still returns `rbacEnabled`, `csrfEnabled`,
`rateLimitingEnabled`, `adminRouteProtected`, `refreshRotationEnabled`,
`clinicScopingEnabled` and `passwordLoginEnabled` as hardcoded `true`, rendered
as a Yes/No control grid. **These no longer feed any score** — that was the
dangerous part and it is fixed — but they are still asserted rather than probed.
They are architectural invariants of the codebase rather than tenant
configuration, so the right fix is to relabel that grid as built-in platform
controls and keep it separate from measured signals, not to fake a probe. The
guard test documents this explicitly rather than pretending otherwise.

---

## Cycle 6 — Feature 3: Evidence linking (G-007)

Making scoring honest without this would have been a lower number nobody could
act on. `POST /evidence` always accepted `controlIds`; the form never sent them,
so **"Missing Evidence: 40" was a number no customer could reduce**, and no
control could move from `unsubstantiated` to `attested`.

The evidence form now lists the workspace's controls with their current status
and lets the author link the ones this record actually supports, with the
consequence stated inline: *a control asserted with no evidence attached is
reported as unsubstantiated and does not count towards readiness.*

### Harness · `server/test/complianceEvidenceLinking.integration.test.ts` — 3 tests

End-to-end over HTTP against a freshly seeded tenant: the seeded baseline no
longer produces 47%; attaching evidence to an unbound control decrements both
`unsubstantiated` and `missingEvidenceCount`; and **evidence linked to nothing
improves nothing** — filing a document against no control must not move the
posture, which is the obvious way to game an evidence-based score.

### Status

| # | Item | Status |
|---|---|---|
| S-001 | Role-editor privilege escalation | **SIGNED OFF** |
| S-002 | Advisory PHI authorization | **SIGNED OFF** |
| 1 | Truthful posture engine | **SIGNED OFF** |
| 2 | Compliance provenance scoring | **SIGNED OFF** |
| 3 | Evidence linking | **SIGNED OFF** |
| 4 | Plan limit enforcement | **SIGNED OFF** |
| 5 | Connection-check honesty | **SIGNED OFF** |
| 6 | Framework crosswalk (SOC 2 ≠ HIPAA) | **OPEN** — highest remaining |
| 7 | Integration connect flow | **OPEN** — largest remaining |
| 8 | Password reset UI | **OPEN** |
| 9 | Evidence approve/reject | **OPEN** |
| 10 | IA consolidation (26 tabs → 11) | **OPEN** |

---

## Cycle 7 — Password recovery is reachable (G-030)

`POST /v1/control-plane/users/:id/password-reset` shipped implemented, guarded,
audited, and covered by `passwordRecovery.integration.test.ts` — with **zero UI**.
It is the only password recovery path in the product, so a clinic user who forgot
their password had no route back in at all.

Added to the Users & Access table: a per-user **Reset password** control with an
inline panel. The copy states plainly that **no email is sent** — there is no
delivery adapter integrated, so the administrator hands the temporary password
over directly — and that all of the user's sessions are revoked. That is the
honest description of what the endpoint does, and inventing a "we emailed them"
message would be exactly the class of claim this whole cycle removed.

Guarded by the truthfulness harness so the UI cannot silently disappear again.

**Not addressed here:** the create-user form still asks the administrator to type
a plaintext temporary password in a `type="text"` field and offers no way to
transmit it — an out-of-band credential handoff. The reset panel uses
`type="password"`, but the real fix is an invite flow with a delivery adapter,
which is a larger piece of work.

---

# Handover

## What changed, in one line

The Governance module used to score itself with numbers it had not measured.
It now measures, and where it cannot measure it says so.

## Shipped (7 cycles, 6 commits, branch `governance/hardening-20260829`)

| Defect | Was | Now |
|---|---|---|
| Role editor | Any MANAGER could grant themselves `admin:manage` | `admin:manage` gate + privilege ceiling |
| Advisory | No authorization on named-patient PHI + revenue | Requires `patient:read` AND `revenue:read` |
| Control Plane score | Pinned at 100% by construction | Derived from probed signals; can and does fail |
| Settings "6/6" | Four literals + two unbootable-without secrets | Same shared engine; agrees with Control Plane |
| Compliance 47% | A constant of the seed file | 17% for an untouched tenant, and it moves |
| Partial credit | `IN_PROGRESS: 0.5` inflated every score | Removed; reported as remaining work |
| Session TTL | Hardcoded 15m on two surfaces | The tenant's enforced value |
| Posture badges | Hardcoded green/amber literals | Live probes, with method and timestamp |
| Location limits | Sold, displayed, enforced nowhere | Enforced at the only write path |
| "Test connection" | Forged `lastSyncAt`, read as "Synced" | Writes no timestamp; `providerContacted: false` |
| Evidence linking | Impossible from any UI | Control picker in the evidence form |
| Password recovery | Endpoint with no UI | Reachable in Users & Access |

**Harness: 39 new tests across 5 files.** The load-bearing ones assert *properties*,
not values — that a score can fail, that it moves with configuration, that two
surfaces agree, that unknowns never inflate, that unlinked evidence improves
nothing, and that a list of specific hardcoded literals never returns.

## Ranked remaining work

Adopting the consultant verdicts, adjusted for what is now already done.

**Before any external pilot**

1. **Framework crosswalk (G-006).** SOC 2 and HIPAA are still the same 12 cloned
   control rows and still report the same number — now honestly, but identically.
   There is no SOC 2 TSC reference (CC1.1…) or HIPAA §164 citation anywhere in
   the repo, so no row maps to a criterion. An auditor spots this in ten seconds.
   Needs a requirement↔control mapping table; it is the cheapest it will ever be.
2. **Evidence file storage + server-computed hash (G-007 remainder).** The vault
   stores no files, and `contentHash` is **client-supplied** — the chain is
   well-formed but anchored to a value the user typed.
3. **Any export.** There is none, anywhere in the module. A compliance officer's
   job is handing an artifact to a third party.

**Wins the pilot**

4. Guided HIPAA Security Risk Analysis — the artifact §164.308(a)(1)(ii)(A)
   legally requires and the reason clinics buy this category at all.
5. Integration connect flow (G-019). Still no UI path configures any of the 19
   catalogue providers, and credentials captured by `/integration-setup` are
   **encrypted and never read** — the live path reads `env.STEDI_API_KEY`.
6. BAA/vendor register wired to the integration hub.

**The moat** (from the compliance consultant, and buildable today)

7. **PHI access review.** `patient.read` is already logged with `resourceId` on
   every chart view, plus `patient.data_exported` and consent events. The
   telemetry for "who opened this patient's record" is already flowing and
   nothing reads it. Vanta and Drata structurally cannot do this.
8. **Minimum-necessary detection** — join access logs against the schedule and
   care team to distinguish treatment relationships from snooping.

**Also open**

- G-027: the posture Yes/No grid still returns architectural literals. Relabel as
  built-in platform controls; do not fake probes.
- Two parallel authz systems (`requireRoles` vs `requirePermission`) — 105
  mutating routes bypass tenant role overrides, including all of control-plane.
- Trials never expire; `PAST_DUE` grants full access; no subscription billing.
- IA: 5 pages / 26 tabs with four duplicated surfaces.
- 27 statuses report a problem with no adjacent control to fix it.

## Environment warning

This work was done in an isolated git worktree
(`scratchpad/gov-wt`, branch `governance/hardening-20260829`) because roughly ten
other Claude Code sessions and a Codex process were concurrently mutating the
main working tree — they reverted these edits twice mid-session and left
`.git/AUTO_MERGE` behind. **Nothing was lost**; stashes were left untouched. Merge
this branch when the tree is quiet.

Three suite failures are pre-existing and reproduce on `main` without these
changes: two `pilotImport` assertions and one Redis namespace test, all
shared-environment contention.

---

## Cycle 8 — Feature 4: The framework crosswalk (G-006)

The highest-ranked remaining defect, and the one an auditor spots in about ten
seconds: SOC 2 and HIPAA reported identical scores because they were **the same
twelve generic categories cloned into both frameworks**. Their scores were
arithmetically incapable of differing. There was also no Trust Services Criterion
reference and no 45 CFR §164 citation anywhere in the repository, so no row could
be mapped to a requirement by an assessor.

### The model

`server/lib/complianceCatalog.ts` is now the single source of truth. Controls are
keyed by **their requirement reference** — `CC6.6`, `164.312(d)`,
`int.isolation.rls` — which is possible with no migration because
`ComplianceControl.controlKey` is already unique per framework.

The frameworks now genuinely differ: SOC 2 carries 13 Trust Services Criteria
(change management, vendor assessment, anomaly monitoring); HIPAA carries 14
Security Rule safeguards (risk analysis, workforce training, business associate
contracts); the internal baseline carries 12 controls the platform can observe
about itself. **The requirement sets are disjoint** — pinned by test.

### The crosswalk is expressed by the signal, not a mapping table

Where several requirements name the same posture signal, one observation
satisfies all of them. Enforcing MFA answers SOC 2 **CC6.6**, HIPAA
**§164.312(d)**, and internal **int.auth.mfa** simultaneously, and is observed
once. That relationship *is* a crosswalk, and it lives where the requirements are
defined rather than in a second table that can drift.

`CONTROL_SIGNAL_BINDINGS` is now **derived** from the catalogue, so a control and
its binding cannot fall out of step.

### Seeded statuses are NOT_IMPLEMENTED throughout

Deliberately. The previous seed shipped six controls as `IMPLEMENTED` with
nothing behind them. A control is now satisfied when it is observed or
evidenced — never because a seed file said so.

### Safe reconciliation

The seed removes controls a framework no longer defines — the old cloned
categories — but **only when nothing references them**: no evidence link, no
task, no exception. No customer work is ever destroyed by the migration.

### Harness · `complianceProvenance` grows to 13 tests

New: SOC 2 and HIPAA define disjoint requirement sets; every SOC 2 key matches a
Trust Services Criterion pattern and every HIPAA key a `164.xxx` citation; the
two frameworks produce **different** measured counts from one system state; one
signal answers requirements across at least three frameworks and includes both
`CC6.6` and `164.312(d)`; and a freshly seeded framework starts at **0%**, not at
a comfortable middle.

### A real behaviour discovered while testing

Creating an evidence record writes an audit event, which on a workspace with an
empty trail legitimately flips `audit_activity` from fail to pass — satisfying
the three requirements crosswalked to it. The score moving because the system
observed something real is correct; the test now asserts only that the
**evidence** substantiates nothing, and documents why the score may move.

### Verification

Full suite: **1516 passing**. The 2 remaining failures are the pre-existing
`pilotImport` assertions, confirmed failing on current `main` without these
changes.
