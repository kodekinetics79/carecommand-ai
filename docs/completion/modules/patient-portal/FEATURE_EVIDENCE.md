# M10 Patient Portal — Remediation Evidence

Date: 2026-08-01  
Delivery pod: portal identity, scheduling/deposit, insurance-integrity, accessibility, and PostgreSQL/RLS remediation  
Gate state: delivery evidence only; independent re-review is required and no acceptance is asserted

## Closed repository findings

| Finding | Implemented control | Executable evidence | Delivery verdict |
|---|---|---|---|
| Credential destination ambiguity/race | Every supplied email/phone is resolved independently across active `Patient` demographics and active/invited `PatientPortalAccount` identities under the same canonical advisory fence. Request-link and signup require one exclusive patient across every identifier, then revalidate immediately before delivery and again before token promotion. Mixed, duplicated, stale, split-plane, or cross-patient identifiers fail closed. | `clinicalWorkflowHardening.integration.test.ts`, `portalCompletion.integration.test.ts`, `portalSignup.integration.test.ts` | PASS — independent re-review pending |
| Cancellation/reschedule payment authority | Staff and portal cancellation/reschedule atomically change the appointment, revoke local URLs/tokens, detach unpaid deposit authority, and create one tenant-scoped `PaymentAuthorityIntent`. Stripe links/sessions complete only on confirmed provider terminal state; failures remain retryable. Signed late settlements after local revocation are quarantined without reducing AR or marking the deposit collected. | `portalAppointmentSelfService.integration.test.ts`, `payments.integration.test.ts`, `paymentsCheckoutBranchSecurity.integration.test.ts` | PASS — live provider and independent re-review pending |
| Portal insurance ambiguity/integrity | Initial primary bootstrap remains idempotent; later additions require explicit primary/secondary intent and a caller-supplied effective start for stable retry identity. Exact retries deduplicate. Replacement preserves omitted effective dates, requires version evidence, deduplicates an already-applied retry, and clears stale payer verification fields. | `portalCompletion.integration.test.ts`; `insurancePolicyIntegrity.integration.test.ts` in the expanded gate | PASS — independent re-review pending |
| Payment-intent RLS and relationship integrity | The new outbox table is FORCE-RLS protected for `app_rls`. A database trigger rejects a payment authority row whose tenant, branch, patient, or appointment scope differs from its payment request. The direct behavioral inventory covers the new table. | `npm run rls:verify`; `npm run test:rls:behavior`; fresh disposable migration run | PASS — independent re-review pending |
| Reschedule slot accessibility | Slot loading is announced with a polite status; provider failures clear stale choices, disable confirmation, and render an assertive alert rather than silently presenting an empty picker. | `portalRescheduleAccessibility.unit.test.tsx`; production TypeScript/Vite build | PASS for repository implementation; external assistive-technology validation open |

## Fresh verification ledger

- Fresh disposable PostgreSQL database: all 106 migrations applied successfully.
- Focused portal identity, self-service appointment, insurance, payment, and accessibility suite: PASS, 80/80 across 6 files.
- Expanded portal, identity, scheduling, intake, insurance, deposits/payments, frontend-contract, and RLS-catalog suite: PASS, 288/288 across 27 files. Final payment/insurance review changes were revalidated separately: PASS, 31/31 across 2 files.
- RLS catalog: PASS; 144 application tables, 132 protected, 12 explicit exemptions, 132 RLS-enabled and FORCE RLS, 548 policies, runtime role non-superuser/non-BYPASSRLS with zero protected-table ownership.
- RLS behavioral coverage: PASS, 1060/1060 across 131 direct adapters; the remaining protected table is function-only.
- `npm run api:typecheck`: PASS.
- `npm run build`: PASS.
- `npm run lint`: PASS.
- `git diff --check`: PASS.
- `npm run verify:prisma-drift`: PASS; only the guard's 122 migration-owned composite foreign keys and 136 migration-owned indexes differ from Prisma's representable schema.

## Remaining external or independent gates

- No independent consultant has accepted this remediation candidate yet.
- Production email/SMS delivery, live payment processor/checkout/deactivation, and live eligibility verification require vendor configuration, contracts, deployment evidence, and supervised pilot validation.
- Guardian/proxy portal authority, signed patient document delivery, and clinical-result release are not modeled; the UI/API remain fail-closed and do not claim those capabilities.
- Supported-browser keyboard and assistive-technology execution remains a release gate. A successful build/static semantic review is not a WCAG conformance claim.
- This evidence supports compliance readiness only; it is not HIPAA, SOC 2, GDPR, or accessibility certification.
