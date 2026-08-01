# Patient access, erasure review, and retention boundaries

Status: repository technical readiness only. This document does not claim HIPAA,
GDPR, SOC 2, medical-record, tax, or jurisdictional compliance.

## Patient access export

`GET /v1/patients/:id/data-export` is an authenticated staff access-export seam.
It requires `patient:export`, resolves the current database-backed role, applies
tenant and assigned-branch scope, and returns the same non-oracular `404` for an
unknown or foreign patient. Archived patient records remain exportable because
archiving retains the designated data.

Schema `2026-08-01.4` is generated in one PostgreSQL `REPEATABLE READ` transaction.
Every allowlisted domain is ordered by its immutable identifier and read in
250-row keyset pages. The inline response supports at most 2,000 rows per
domain, 20,000 charged rows across the request, and 8 MiB of canonical serialized
payload. The patient row and all seven attribution-anchor result sets are charged
before export domains (which are charged again when serialized). If any limit is
exceeded, the transaction records a PHI-free blocked-generation audit event and
returns `409`; it never returns a partial archive. An approved encrypted artifact
store and authenticated delivery job must be added before larger exports can be
delivered.

Branch-bearing rows are filtered to the staff member's assigned branch. Legacy
models with independent patient/lead/appointment/request links require every
populated anchor to agree. A contradictory anchor blocks the complete export for
supervised correction instead of letting an inclusive match disclose a different
person's row. Multi-link receptionist call logs and their call-scoped evidence
are explicitly unavailable until the schema enforces one subject binding.
Appointment requests carrying `callLogId` fail the entire automatic export
closed, regardless of whether their patient attribution came from direct
patient, lead, or booked-appointment linkage; their call-derived fields are
listed as unavailable and require supervised review.

The response includes:

- a per-domain manifest with total/exported, unavailable, truncation, and
  redaction facts;
- explicit unavailable reasons for records that cannot be safely linked to one
  patient or whose binary/provider retrieval is not implemented;
- a deterministic SHA-256 integrity hash;
- `Cache-Control: private, no-store` and a static attachment filename;
- PHI-free request, generation, blocked-generation, and response-prepared audit
  events.

`response_prepared` does not mean the socket completed or that the patient
received or downloaded the file.
The response explicitly records `recipientDeliveryConfirmed: false`; there is
no fake patient-facing storage, expiry, revocation, or delivery lifecycle.

Security credentials and internal metadata are redacted recursively, including
portal/public tokens and hashes, payment bearer URLs, recording URLs, object
storage keys, credentials, signatures, cookies, authorization values, request
and network metadata, idempotency/correlation values, and unreviewed raw
provider envelopes. Personal record values such as demographics, consent,
clinical readings, appointment history, and insurance membership remain in the
authorized export.

Some repositories cannot be automatically attributed to one patient without a
false disclosure. The manifest therefore marks legacy contact-only receptionist
requests/opt-outs, hash-only inbound suppressions, unresolved portal-access
requests, aggregate integration/provider sync logs, portal token records, and
external binary artifacts unavailable. Add durable patient foreign keys and a
reviewed migration before moving one of these stores into the automatic export.
Reputation/review-request records with unenforced review pointers and intake
revisions linked only through `reopenedFromPacketId` are also explicitly
unavailable rather than guessed.

## Archive is not erasure

The patient `DELETE` API is archive-only. It sets `deletedAt`, records an audit
event, and disables portal access; it does not remove clinical, financial,
consent, suppression, DNC, or audit records. Archived records remain within the
access-export scope for authorized privacy/HIM staff.

There is no general-purpose patient hard-delete job. Do not represent an archive
as GDPR erasure, HIPAA record destruction, processor deletion, or backup expiry.

## Erasure request/review plan

Until a controller-approved workflow and schema exist, an erasure request is an
external case-management item. A reviewer must:

1. Verify identity and authority without placing identity evidence in ordinary
   logs.
2. Freeze destructive processing and discover active litigation, complaint,
   payer, payment-dispute, clinical-safety, consent/DNC, security, and other
   legal holds.
3. Determine controller/processor role, jurisdictions, record classes, legal
   bases, statutory/contractual retention, and whether restriction, archive,
   correction, anonymization, or deletion is permitted for each class.
4. Preserve clinical/financial/audit/consent/suppression evidence when retention
   or accountability overrides erasure; document the reason and response scope.
5. Issue processor deletion requests only through approved vendor APIs and retain
   non-PHI request/confirmation/failure evidence.
6. Track encrypted backup expiry/restore suppression so data is not silently
   reintroduced.
7. Obtain a second-person privacy/HIM approval, execute idempotently, reconcile
   counts, and provide a truthful response identifying retained classes.

Legal hold always wins over a destructive lifecycle action. Revoked consent,
opt-out, DNC, audit, and lifecycle receipts must not be deleted in a way that
reactivates outreach or removes accountability.

## Executable coverage inventory

`server/lib/dataLifecycleInventory.ts` maps every Prisma model exactly once to
a policy class, safe repository action, automation status, hold precedence, and
patient-erasure disposition. `npm run verify:data-lifecycle-coverage` parses the
Prisma schema and fails on a missing, extra, or duplicate model. The gate is part
of `npm run check`.

This is a coverage and drift control, not deletion authorization. Most entries
remain `POLICY_REQUIRED_NO_AUTOMATION` or
`PRESERVE_UNTIL_APPROVED_POLICY_AND_LEGAL_REVIEW`. The only automated semantics
implemented in the repository are field-level receptionist recording/transcript
expiry with call-scoped legal holds; deployment scheduling and provider deletion
must still be evidenced externally.

The inventory records legal-hold blocking as a policy requirement and separately
marks enforcement as either receptionist-call-scoped or not implemented. It must
not be consumed as evidence of a universal legal-hold control.

Baseline provisioning conditionally repairs only exact historical seed
fingerprints that used misleading legal-basis text. Each repair writes one
PHI-free, idempotent `compliance.retention.legacy_baseline_repaired` audit event;
controller-modified rows are never overwritten by the baseline retry. The seed
function accepts only an explicit active-Prisma-transaction context, so repair
and audit provenance roll back together and can be retried atomically.

## External blockers

- Controller-approved HIPAA/GDPR/state/medical-record/tax/payer retention matrix
- DSR case, identity-verification, exception, and two-person approval workflow
- Universal legal-hold registry beyond receptionist call artifacts
- Approved encrypted export object store, malware controls, expiry and revocation
- Patient-authenticated delivery/download receipts and step-up authentication
- Vendor/processor deletion APIs, retry/dead-letter handling, and confirmations
- Encrypted backup inventory, expiry evidence, and restore suppression procedure
- Privilege/third-party-content review for free text, recordings, and documents
- Counsel/HIM validation of access scope, format, deadlines, and denial/extension notices
