# Data retention and disposal policy

> **DRAFT: FOR LEGAL REVIEW.** Not in force. The periods below are proposals. Medical-record, financial and consent periods vary by state, specialty and patient age, and counsel must set them.

As of 28 December 2026, `main` at `659564f`. Owner: [Privacy Officer: not yet named].

## 1. Who decides

The clinic is the covered entity and owns its records. CareCommand keeps them on the clinic's instructions under the [BAA](clinic-baa-template.md), and deletes or returns them when the agreement ends.

## 2. Proposed periods, and what actually happens

"Set in product" is the default each clinic is given. **A recorded period deletes nothing unless the last column says so.**

| Data | Set in product | Proposed rule | Deleted automatically today |
| --- | --- | --- | --- |
| Patient record | 2,555 days (7 years) | Longer of 7 years after last contact, or the state rule including minors | No. Delete only marks the record hidden |
| Appointments | 7 years | As patient record | No |
| Payments | 7 years | Tax and financial record rules | No |
| Audit records | 7 years | At least 6 years | No. The database blocks deletion |
| Compliance evidence | 10 years | At least 6 years | No |
| Security records | 3 years | 6 years for anything that documents a HIPAA action | No |
| Call recordings | 30 days | 30 days unless the clinic and counsel require otherwise | **Yes, the link held by CareCommand** |
| Call transcript summaries | 90 days | 90 days | **Yes** |
| Caller name, number, call details | Not set | Set a period | No |
| Messages, intake answers, consent history, insurance checks, portal data, device data | Not set | Set a period for each. Keep consent and opt-out records at least as long as needed to prove them | No |
| Server and vendor logs | Vendor default | Record each vendor's period; keep security logs at least 90 days hot and longer where needed | Vendor dependent; not verified |
| Database backups | Vendor default | Record the period; deleted data leaves backups when they expire | Vendor dependent; not verified |

HIPAA itself requires policies, procedures and required records to be kept six years (45 CFR 164.316(b)(2), 164.530(j)). It does not set medical-record periods; state law does.

## 3. How the call purge works today

- The background worker runs it daily. It does nothing if the worker or Redis is not running.
- It handles up to 100 expired calls per clinic per run.
- It clears the recording link and the transcript summary held by CareCommand, and records each step.
- It asks Retell to delete the call only when nothing is left locally and no legal hold exists.

Known limits (confirmed in code):

- A call with neither a recording link nor a summary is never selected, so **Retell is never asked to delete it**.
- A failed Retell deletion is recorded but **not retried**.
- Retell's own retention and backups are not verified.

## 4. Legal holds

**Policy:** when litigation, an audit, an investigation or a records request is reasonably expected, the Privacy Officer places a written hold naming the data, reason and authority. Deletion stops for that data until release.

**Today:** the database can store holds on calls and the purge respects them, but **no screen or API creates one**, and no other data type supports holds. PR #83 (open) proposes a dry run, a ceiling and legal holds; re-check after merge. Until then, a hold means stopping the purge job.

## 5. Patient requests

Access, amendment and accounting requests go to the clinic. CareCommand helps within the time in the BAA.

- The product export is **incomplete**: no calls, messages, portal or device data, and at most 1,000 rows per category. Until fixed, engineering assembles the rest by hand and records it.
- Deletion requests do not override a required retention period. Counsel decides each case.

## 6. When a clinic leaves

1. Agree export format and date; give the clinic the export.
2. After written confirmation, destroy the data in the database, Redis, and each vendor in the [register](subprocessor-register.md).
3. Let backups expire; restrict them until they do.
4. Give the clinic a certificate of destruction. Keep audit and compliance records for their required period, under the BAA's protections.

**Today** the platform has no route that exports and destroys a clinic's data, and offboarding appears only as a plan in internal notes. A tool or written procedure must exist before the BAA's return-or-destroy clause can be honoured.

## 7. Disposal

Use each vendor's deletion features. Wipe or destroy company devices before reuse. Never move patient data to personal storage.
