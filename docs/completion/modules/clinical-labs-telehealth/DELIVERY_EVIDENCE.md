# M08 Clinical Workspace, Documents and Virtual Appointments — Delivery Evidence

Status: repository candidate prepared for independent clinical-safety review. No independent acceptance or production-readiness claim is made here.

## Product boundary

- `/doctor-workspace` is a provider appointment summary. It does not measure productivity, clinical quality, utilization, ratings, repeat visits, or follow-up performance when governed sources are absent.
- `/labs` is a document and partner-report metadata tracker. It is not a laboratory-result system, diagnostic workflow, file repository, or EHR.
- `/telehealth` is an active-branch virtual appointment schedule. The application does not host video, a waiting room, or session notes.
- Encounter notes, diagnoses, allergies, medications, orders, referrals, hosted video sessions and lab results are not implemented and are excluded from pilot and sales claims.

## Implemented controls

| Surface | Control | Executable evidence |
|---|---|---|
| Provider summary | Appointment-derived values; canceled/deleted exclusion; clinic-time attribution; historical branch attribution; unavailable metrics stay null | `clinicalWorkflowTruth.integration.test.ts`, `clinicalAdapters.unit.test.ts`, `endpointAuthorization.integration.test.ts` |
| Partner reports | Valid state transitions, source evidence, final-review attestation, stale-write conflict, concurrency serialization, atomic audit, tenant/branch isolation | `clinicalWorkflowTruth.integration.test.ts`, `clinicalWorkflowHardening.integration.test.ts`, `endpointAuthorization.integration.test.ts` |
| Virtual appointments | Active branches only; clinic-local current day; canonical provider; latest intake status; financial redaction; explicit unsupported capabilities | `clinicalWorkflowTruth.integration.test.ts`, `endpointAuthorization.integration.test.ts` |
| User experience | Loading states do not render false zero/empty claims; live failures are announced as alerts; cursor continuation and review dialogs are accessible | `clinicalPaginationAndReviewFrontend.unit.test.tsx` |

## Required gate

The independent reviewer must challenge clinical implication, minimum-necessary access, branch isolation, unsafe empty/error behavior, unsupported video claims, source-document review wording, and sales/demo scripts. Acceptance requires zero open P0, P1, or P2 repository findings on the exact commit and tree.

## Author verification

- Fresh disposable PostgreSQL database: all 105 migrations applied successfully.
- Focused clinical/API authorization regression: 5 files, 53 tests passed.
- API and client TypeScript checks passed.
- Full repository lint and production build passed.
- `git diff --check` passed.

## External activation items

- Hosted video requires vendor selection, security/privacy review, contractual BAA/DPA determination, tenant configuration, URL/session threat modeling, operational monitoring, and executable end-to-end evidence.
- EHR or laboratory integrations require explicit data contracts, provenance, reconciliation, consent/minimum-necessary analysis, retention rules, immutable amendment/signoff semantics where applicable, and clinical-safety validation.
- Browser E2E was not produced because the local in-app browser capability was blocked by the current execution policy; unit/integration evidence must not be represented as browser proof.
