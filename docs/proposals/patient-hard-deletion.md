# Proposal: hard deletion of patient records

Status: **proposal only. Nothing here is built.** It needs the owner's yes, and the
retention answers below need a lawyer's.

## Today

`DELETE /v1/patients/:id` is a soft delete: it sets `deletedAt`, refuses while
future appointments exist, and disables portal access. Every record stays in the
database.

## Why a plain `DELETE` does not work

Read from `prisma/schema.prisma` and `prisma/migrations/`, not yet run:

| Obstacle | Tables | Effect of deleting the `Patient` row |
|---|---|---|
| `ON DELETE RESTRICT` | Appointment, StaffTask, EligibilityExecution, NotificationEvent, ReceptionistCallLog, ReceptionistVoiceConsentEvent, ReceptionistCallTarget, ReceptionistOutboundProviderIntent | Delete is refused |
| Append-only triggers | ConsentEvent, AuditEvent, NotificationDeliveryAttempt, ReceptionistRecordingConsentEvent, ReceptionistArtifactLifecycleEvent, ReceptionistVoiceConsentEvent, ReceptionistOutboundProviderIntent | Rows cannot be removed, including through a cascade (ConsentEvent is declared `CASCADE`). The outbound intent stores the dialled phone number |
| Append-only for some rows | NotificationEvent (appointment confirmation and reminder sources) | Those rows cannot be removed; others can |
| Append-only for the application role | ConversationReplyAttempt, which is `ON DELETE RESTRICT` to Conversation | The application cannot delete a conversation that has a reply attempt |
| No foreign key | CampaignDelivery, PatientPortalAccount, MonitoringRule, DeviceReading, ReadingAlert, PatientDeviceEnrollment, PatientConsent, RPMBillingReadiness, MorningBriefingSignal | Rows are silently orphaned, still carrying the patient's data |
| `ON DELETE SET NULL` | Conversation, Lead, Review, payments, intake packets and others | Row survives, unlinked but still holding names, messages or answers |

Data also lives outside the database: Retell call recordings, SMS and email
provider logs, payment and eligibility vendors, and backups.

## Recommendation: erase the identity, keep the shell

Keep the `Patient` row as a tombstone (same id, no personal data) and erase
content around it. Foreign keys and append-only evidence stay intact.

1. **Erase** direct identifiers on `Patient` and on rows that copy them (call
   logs, call targets, leads, portal account, intake answers, messages).
2. **Delete** content with no legal retention duty: call recordings and
   transcripts, conversation text, marketing records, device rows not part of the
   medical record, portal tokens.
3. **Retain** what law or contract requires (medical record, billing, consent and
   audit evidence) until its retention period ends, then remove it on schedule.
4. **Delegate** to vendors (Retell first) and record each confirmation or failure.
5. **Record** an erasure certificate: who asked, who approved, what was removed,
   what was kept and why. No patient data in it.

Two things still need a decision, because append-only rules block them:

- `ReceptionistOutboundProviderIntent` keeps the dialled phone number. Erasing it
  needs a narrow, audited exception in its trigger, or a lawyer's view that it is
  retained evidence.
- Conversations with reply attempts cannot be deleted by the application. Erase
  their message text in place and keep the rows.

The alternative, deleting the row outright, means dropping the append-only
guarantees and editing about a dozen foreign keys. It is not recommended.

## Safeguards

- Refuse while any active legal hold, open payment or future appointment exists.
- Require two people: one requests, another approves (`compliance:manage`).
- Dry run first, returning per-table counts; execute only against that plan.
- A waiting period (suggested: 30 days) during which the request can be withdrawn.
- Re-apply erasures after any restore from backup.

## Decisions needed before building

1. Which jurisdictions apply (HIPAA alone, UK GDPR, others)? HIPAA gives no right
   to erasure; GDPR does, with exemptions for health records.
2. Retention periods per record class. `dataRetentionDays` (default 2555 days)
   bounds only call recordings and transcripts, and only when the cap is enabled.
3. Who may approve an erasure.
4. Do consent and audit records keep the patient id after erasure (recommended:
   yes), or must that be pseudonymised too?

## Size

Roughly: one additive migration (erasure request table with row-level security),
a per-table erasure map with a test that fails when a new model gains
`patientId` without an entry, vendor deletion calls, and two routes.
