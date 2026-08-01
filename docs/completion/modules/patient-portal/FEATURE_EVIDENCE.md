# M10 Patient Portal — Remediation Evidence

Date: 2026-08-01  
Delivery pod: portal identity, scheduling/deposit, insurance-integrity, accessibility, and PostgreSQL/RLS remediation  
Gate state: delivery evidence only; independent re-review is required and no acceptance is asserted

## Closed repository findings

| Finding | Implemented control | Executable evidence | Delivery verdict |
|---|---|---|---|
| Credential destination ambiguity/race | Canonical email/phone advisory locks are shared by request-link, signup, staff approval, profile reconciliation, and pending-token promotion. Each path rechecks uniqueness under the fence; mixed or shared destinations cannot mint or activate a credential. Test-hook purposes distinguish issuance from promotion. | `clinicalWorkflowHardening.integration.test.ts`, `portalCompletion.integration.test.ts`, `portalSignup.integration.test.ts` | PASS — independent re-review pending |
| Booking/reschedule deposit drift | Direct booking creates the appointment, deposit requirement, business evidence, and critical audits in one transaction. Reschedule recomputes/cancels/updates rule-derived unpaid requirements and invalidates stale checkout material in the appointment transaction, while preserving deliberate staff-created requirements. Any collected amount or succeeded payment blocks the move and records a manual-review audit without changing the appointment. | `portalAppointmentSelfService.integration.test.ts`, `portalBooking.integration.test.ts`, `paymentsCheckoutBranchSecurity.integration.test.ts` | PASS — independent re-review pending |
| Portal insurance ambiguity/integrity | Initial primary bootstrap remains idempotent; any later mutation requires explicit secondary or replacement intent. Coverage order/effective range use serializable transaction/CAS and the database exclusion constraint; conflicts map to HTTP 409. Member changes clear `payerReference` and verification evidence. | `portalCompletion.integration.test.ts`; existing `insurancePolicyIntegrity.integration.test.ts` in the broader insurance gate | PASS — independent re-review pending |
| Fresh RLS catalog false failures/gaps | Runtime privilege classification now recognizes database-owned mutation surfaces for `PartnerReport`, `User`, and `UserClinicAccess`, and explicitly classifies migration-only PartnerReport provenance tables as no-runtime-access evidence. No table privilege was broadened and behavioral isolation remains unchanged. | `npm run rls:verify`; `server/test/rlsBehavioralCoverage.integration.test.ts` | PASS — independent re-review pending |
| Portal async accessibility feedback | Loading skeletons, action results, failures, opt-out results, and payment acknowledgements expose status/alert/live-region semantics. Spinner-only buttons now retain accessible names. Insurance UI requires explicit add-secondary versus replace choice. | Production TypeScript/Vite build; static source review. Browser/assistive-technology execution remains open. | PASS for repository implementation; external validation open |

## Fresh verification ledger

- Fresh disposable PostgreSQL database: all 105 migrations applied successfully.
- Final focused portal/identity/scheduling plus checkout-concurrency suite: PASS, 72/72 across 7 files.
- Expanded portal, identity, scheduling, intake, insurance, deposits/payments, frontend-contract, and RLS-catalog suite: PASS, 303/303 across 27 files.
- RLS catalog: PASS; 143 application tables, 131 protected, 12 explicit exemptions, 131 RLS-enabled and FORCE RLS, runtime role non-superuser/non-BYPASSRLS.
- RLS behavioral coverage: PASS, 1052/1052.
- `npm run api:typecheck`: PASS.
- `npm run build`: PASS.
- `npm run lint`: PASS.
- `git diff --check`: PASS.
- `npm run verify:prisma-drift`: FAIL on the inherited base: the Prisma schema contains substantial receptionist/campaign/intake models and constraints absent from the 105-migration history. This remediation changes neither `prisma/schema.prisma` nor `prisma/migrations`; the repository-wide migration gap remains a release blocker and must be resolved in the integrated release candidate.

## Remaining external or independent gates

- No independent consultant has accepted this remediation candidate yet.
- Production email/SMS delivery, live payment processor/checkout, and live eligibility verification require vendor configuration, contracts, deployment evidence, and supervised pilot validation.
- Guardian/proxy portal authority, signed patient document delivery, and clinical-result release are not modeled; the UI/API remain fail-closed and do not claim those capabilities.
- Supported-browser keyboard and assistive-technology execution remains a release gate. A successful build/static semantic review is not a WCAG conformance claim.
- This evidence supports compliance readiness only; it is not HIPAA, SOC 2, GDPR, or accessibility certification.
