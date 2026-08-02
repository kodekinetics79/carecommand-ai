# M10 Patient Portal — Remediation Evidence

Date: 2026-08-01
Delivery pod: portal identity, scheduling/deposit, insurance-integrity, accessibility, and PostgreSQL/RLS remediation
Gate state: delivery evidence only; independent re-review is required and no acceptance is asserted

## Closed repository findings

| Finding | Implemented control | Executable evidence | Delivery verdict |
|---|---|---|---|
| Credential destination ambiguity/race | Every supplied email/phone is resolved independently across active `Patient` demographics and active/invited `PatientPortalAccount` identities under the same canonical advisory fence. Request-link and signup revalidate around delivery; token redemption now locks the same fence and re-proves one exclusive patient before consumption/session issuance. Ambiguous outstanding links are invalidated, and the upgrade migration expires all pre-control login links. | `clinicalWorkflowHardening.integration.test.ts`, `portalCompletion.integration.test.ts`, `portalSignup.integration.test.ts`, `portalLegacyAuthorityBackfill.integration.test.ts` | PASS — independent re-review pending |
| Cancellation/reschedule payment authority | One appointment-scoped transaction/advisory fence now serializes staff and portal cancellation/reschedule, deposit synchronization, link claim/reuse, provider return, and finalization. Every boundary revalidates appointment and requirement state. If cancellation wins while a provider call is in flight, returned authority is cleared locally and provider deactivation is drained immediately; settled financial status is preserved while reusable checkout authority is still revoked. Exhausted leases and ordinary retry exhaustion atomically create audit evidence and a critical operator task. Only OWNER/ADMIN/BILLING may perform a reasoned reset for another bounded retry cycle. Provider outcomes missing a provider reference remain quarantined for explicit reconciliation rather than being silently completed. | `portalAppointmentSelfService.integration.test.ts`, `payments.integration.test.ts`, `paymentsCheckoutBranchSecurity.integration.test.ts`, `portalLegacyAuthorityBackfill.integration.test.ts` | PASS — live provider and independent re-review pending |
| Portal insurance ambiguity/integrity | Initial primary bootstrap remains idempotent; later additions require explicit primary/secondary intent and a caller-supplied effective start for stable retry identity. Exact retries deduplicate. Replacement preserves omitted effective dates, requires version evidence, deduplicates an already-applied retry, and clears stale payer verification fields. | `portalCompletion.integration.test.ts`; `insurancePolicyIntegrity.integration.test.ts` in the expanded gate | PASS — independent re-review pending |
| Payment-intent RLS and relationship integrity | The new outbox table is FORCE-RLS protected for `app_rls`. A database trigger rejects a payment authority row whose tenant, branch, patient, or appointment scope differs from its payment request. The direct behavioral inventory covers the new table. | `npm run rls:verify`; `npm run test:rls:behavior`; fresh disposable migration run | PASS — independent re-review pending |
| Slot-provider and booking-result truth | Booking and reschedule loading clear stale choices. Provider failures disable the slot picker/confirmation, render an assertive error, and never misstate a provider outage as “No open slots.” After a successful booking, the receipt remains visible while availability refreshes. | `portalRescheduleAccessibility.unit.test.tsx`; production TypeScript/Vite build | PASS for repository implementation; external assistive-technology validation open |

## Fresh verification ledger

- Fresh disposable PostgreSQL database: all 107 migrations applied successfully.
- Focused portal identity, self-service appointment, insurance, payment, migration-upgrade, and accessibility suite: PASS, 91/91 across 7 files.
- Expanded portal, identity, scheduling, intake, insurance, deposits/payments, frontend-contract, and RLS-catalog suite: PASS, 345 passing and 1 skipped across 36 files under its required non-silent request-logging configuration.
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
