# Clinic Payment Settings Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task.

**Goal:** Each clinic takes payments with its own settings: Stripe confirmed automatically with the clinic's own keys, or any provider by payment link.

**Architecture:** One resolver (`server/lib/clinicPayments.ts`) reads the clinic's `PaymentProviderConnection`; every place that asked the environment asks it instead. Platform Admin gets a new route file and panel. The Stripe webhook address carries the clinic id.

**Tech Stack:** Fastify 5, Prisma 7, Zod 4, Vitest, React.

**Spec:** `docs/superpowers/specs/2026-12-29-clinic-payment-settings-design.md`

## Global Constraints

- `providerKey` is `stripe` or `link`; one active (`status: 'connected'`) connection per clinic.
- Secrets are encrypted with `encryptSecret` and held in `configuration`. No response or audit record contains `configuration` or a secret.
- The platform-wide Stripe key is never used for clinic payments.
- A link payment never becomes paid except through `PATCH /payment/:id/status`.
- Currency stays USD. No new automatic providers. No clinic-staff settings screen.
- No migration (RLS is already forced on `PaymentProviderConnection`). Platform routes write as the runtime role in clinic context.
- No real Stripe calls; tests stub `fetch`.

## Decisions since the spec

- `POST /v1/revenue-protection/webhooks/stripe` (platform secret) is removed.
- Boot no longer requires `STRIPE_SECRET_KEY` / `STRIPE_WEBHOOK_SECRET`. URL rules and "enterprise may not mock payments" stay.
- A turned-off Stripe connection keeps verifying webhooks, so money in flight is recorded.
- Saving Stripe keys requires both values, so the stored webhook secret is always replaced.

## Review Focus

1. Stripe payment-link completion carries `payment_link`, not the link id in `object.id` → the payment is confirmed (Task 3).
2. New Stripe keys saved over old ones → the old webhook secret stops working (Task 3).
3. Stored secret cannot be decrypted (encryption key changed) → "not set up", nothing sent (Task 1).
4. Webhook to an unknown or malformed clinic id → refused without a 500 (Task 3).
5. Link that is not `https`, or carries a user name or password → 400 (Task 2).

---

### Task 1: Resolve the clinic's provider

**Files:**
- Create: `server/lib/clinicPayments.ts`, `server/test/helpers/clinicPayments.ts`, `server/test/clinicPayments.integration.test.ts`
- Modify: `server/lib/deposits.ts` (remove `paymentProviderStatus`), `server/modules/revenue-protection.ts` (providers, `/payment/request`, `/payment-link`), `server/modules/payments/checkout.ts`
- Modify tests: `providerFailureHonesty.unit.test.ts`, `vendorPayloadMinimisation.integration.test.ts`

**Interfaces (produces):**
```ts
type ClinicPayments =
  | { kind: 'stripe'; connectionId: string; secretKey: string }
  | { kind: 'link'; connectionId: string; displayName: string; url: string }
  | { kind: 'mock' } | { kind: 'none' };
loadClinicPayments(tenantId: string, client = db): Promise<ClinicPayments>
paymentStatusOf(p): { provider: 'stripe'|'link'|'mock'|'none'; name: string; mode: 'mock'|'sandbox'|'live'|'unconfigured'; configured: boolean; mock: boolean; setupRequired: boolean }
paymentProviderStatus(tenantId, client?)   // paymentStatusOf(await load…)
connectionIdOf(p): string | undefined
createPaymentProvider(p: ClinicPayments)   // in revenue-protection.ts
new StripePaymentProvider(secretKey: string); new LinkPaymentProvider(url: string, displayName: string)
// test helpers
connectStripe(tenantId, { secretKey, webhookSecret, status? }); connectLink(tenantId, { url?, displayName?, status? })
stripeSignature(body, secret, ts?); stripeWebhookUrl(tenantId)
```

- [ ] Failing tests: "clinic A's link uses A's key, B's uses B's" (assert the `Authorization` header of the stubbed Stripe calls); "a clinic with no settings sends nothing" (`status: 'setup_required'`, fetch not called, with `PAYMENT_PROVIDER='stripe'` and a platform key set); "an unreadable stored secret counts as not set up"; "a link payment carries the clinic's link and stays unpaid until marked collected"; "FRONT_DESK may not mark it collected" (403); "mock mode with no settings keeps the demo provider".
- [ ] Run `sh /private/tmp/claude-501/vptest.sh clinicPayments` → FAIL.
- [ ] Implement. Link outcomes carry no `providerReference`. New payment requests record `paymentProviderConnectionId`.
- [ ] Run again plus `providerFailureHonesty vendorPayload` → PASS. Commit.

### Task 2: Platform Admin routes

**Files:**
- Create: `server/modules/platform/paymentSettings.ts`, `server/test/platformPaymentSettings.integration.test.ts`
- Modify: `server/app.ts` (register under `/v1/platform`)

**Interfaces (produces):** `GET|PUT|DELETE /v1/platform/tenants/:tenantId/payment-settings`, all `PLATFORM_ADMIN` plus a live `SupportAccessSession` with this `platformUserId`. Response:
```ts
{ active: 'stripe'|'link'|null, stripe: { secretKeySet, webhookSecretSet }, link: { displayName: string|null, url: string|null }, webhookPath: string }
```
PUT body: `{ provider: 'stripe', secretKey: sk_|rk_ (test|live), webhookSecret: whsec_ }` or `{ provider: 'link', displayName, url }`. Saving one disables the other. DELETE disables the active one.

- [ ] Failing tests: saving without a support session, and with another operator's session, is 403 `support_session_required` and stores nothing; saved secrets are encrypted in the row and absent from every response and audit row; saving `link` disables `stripe`; DELETE turns payments off; bad keys and bad URLs are 400; a clinic user's token is refused.
- [ ] Run → FAIL. Implement. Audit actions `tenant.paymentSettings.saved` / `.disabled` with provider name only. Run → PASS. Commit.

### Task 3: Per-clinic Stripe webhook

**Files:**
- Modify: `server/modules/revenue-protection.ts` (webhook plugin), existing money tests and `*.verify.ts` scripts that post to the old address
- Create: `server/test/clinicStripeWebhook.integration.test.ts`

**Interfaces:** `POST /v1/revenue-protection/webhooks/stripe/:clinicId`. Order: parse clinic id → read that clinic's webhook secret (any status) → verify → find the payment inside that clinic (`object.id`, `object.payment_intent`, `object.client_reference_id`, `object.payment_link`) → claim idempotency → existing state machine.

- [ ] Failing tests: signed with A's secret confirms A's payment; signed with A's secret and naming B's payment changes nothing, at either address; bad signature changes nothing (400); replaced secret is refused; turned-off connection still confirms; a `checkout.session.completed` carrying `payment_link` confirms a link-based request; unknown and malformed clinic ids get 503/404; the old address is 404.
- [ ] Run → FAIL. Implement. Move the existing suites to the new address with `connectStripe`. Run all payment suites → PASS. Commit.

### Task 4: Status screens answer per clinic

**Files:** `server/lib/providerRails.ts`, `server/modules/{operations,settings,control-plane}/routes.ts`, `server/modules/platform/providerConsole.ts`, `server/modules/revenue-protection.ts` (`/integration-status`)

- [ ] Failing test (in `clinicPayments.integration.test.ts`): with clinic A on Stripe, B on a link, C on nothing, under `PAYMENT_PROVIDER=stripe` with no platform key, capabilities / provider-status / integration-status / finance rails report A and B set up and C not, and no body contains `gcm$`. The console Stripe probe and test link use the clinic's key.
- [ ] Run → FAIL. Implement; a `link` rail appears only for a clinic using a link. Run → PASS. Commit.

### Task 5: Boot rules

**Files:** `server/config/env.ts`, its existing test, `.env.example`

- [ ] Failing test: `PAYMENT_PROVIDER=stripe` with no platform keys boots; loopback success URL still fails; enterprise with `mock` still fails.
- [ ] Run → FAIL. Delete the two requirements. Run → PASS. Commit.

### Task 6: Platform Console panel

**Files:**
- Create: `src/components/platform/ClinicPaymentSettings.tsx` and `.test.tsx`
- Modify: `src/lib/platformAdmin.ts`, `src/pages/PlatformConsole.tsx` (mount on the clinic's provider tab; no test-link button on the `link` rail)

- [ ] Failing test: secret inputs start empty and are cleared after save; only "set / not set" is shown; the webhook address is shown; Turn off calls DELETE; the server's support-session message is shown.
- [ ] Run `npx vitest run --project web ClinicPaymentSettings` → FAIL. Implement. PASS. Commit.

### Task 7: Verify and open the PR

- [ ] Full server and web suites, `npm run api:typecheck`, `npm run lint`, `npm run build`, `npm run rls:verify`.
- [ ] One fresh reviewer reads the whole diff; fix what it finds.
- [ ] Push, open a PR against `main`: depends on #89; old webhook route removed, so refunds and disputes on platform-account payments are no longer recorded; the spec's Known limits. Do not merge or deploy.
