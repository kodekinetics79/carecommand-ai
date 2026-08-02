# M17 Reputation and Competitive Intelligence — Delivery Evidence

## Implemented security boundary

- Review response mutations use `app_record_review_response`; legacy reconciliation uses `app_reconcile_review_response`. Both independently resolve the active persisted `User.role`, require the request tenant/actor GUCs to match, hold the `role-permissions:<tenant>:<role>` authority lock, and enforce the tenant `RoleDefinition.permissions` replacement array. When no non-null override exists, the exact code defaults are `OWNER`, `ADMIN`, `MANAGER`, and `FRONT_DESK`.
- Direct runtime review `UPDATE` and `DELETE` are revoked and trigger-fenced. Runtime `INSERT` may create only an internal, unresponded row. Governed mutations bind tenant, branch, expected version, response state and audit insertion in one transaction.
- Dirty legacy repairs write an immutable SHA-256 receipt over a canonical bounded snapshot of every changed original field. Review text, AI draft text and evidence references enter the snapshot only as SHA-256 plus byte length; raw narrative/direct patient content is not copied. Tenant/resource identifiers, timestamps, hashes and lengths remain restricted, minimized regulated evidence in context.
- Ambiguous legacy `responded=true` rows never become terminal. They normalize to `reconciliation_required`, `responded=false`, remain visible as needs-review, and create a governed `StaffTask`. Staff may restore available content as a local draft or mark the row truthfully unresponded; the primitive closes the task and appends a minimized audit.
- External response attestation is evidence recording only. It rejects `platform=internal` and accepts only a bounded provider receipt, HTTPS URL, or external-reference contract. Responses explicitly report that CareCommand neither published the response nor verified it with the provider.

## Explicitly incomplete delivery lifecycle

Review-request delivery is not production-complete. The current model and UI expose stored status only. Before any autonomous review-request campaign can launch, the module still needs:

1. purpose-specific patient consent authority;
2. channel and recipient suppression/opt-out evaluation;
3. a durable provider-intent/outbox record before send;
4. authenticated provider callback ingestion and state transitions;
5. bounded retries with backoff;
6. terminal dead-letter and staff reconciliation workflow.

No current endpoint should be interpreted as proof that a review request was delivered, opened, or acted upon by a provider.

## Acceptance evidence

- `server/test/reputationLifecycleMigration.integration.test.ts`: dirty repair receipts, fail-closed reconciliation tasks, default/override/revoked/malformed database authorization, impersonation and branch denial, external evidence contract, atomic task closure and direct-DML fences.
- `server/test/endpointAuthorization.integration.test.ts`: API idempotency, branch binding, draft truth, internal-attestation rejection, case lifecycle and exact pending status.
- `server/test/reputationTruthfulness.unit.test.ts`: UI/API provenance language and evidence-contract source guard.
- `server/test/clinicRadarTruthfulness.unit.test.tsx`: nullable rating, source failure, retry and branch-scoped Radar regression.

Status: implemented for review storage, draft/attestation recording, reconciliation, case triage and Radar truthfulness; independent acceptance pending. Autonomous review-request delivery remains partial and is not launch-ready.
