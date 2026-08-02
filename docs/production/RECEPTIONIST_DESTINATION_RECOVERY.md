# Receptionist Destination Failed-Migration Recovery

This is the fail-closed DBA procedure for an unresolved failed attempt of
`20260730143000_receptionist_configuration_integrity`. It does not authorize a
deployment, certify HIPAA/SOC 2/GDPR compliance, choose a destination winner,
or activate telephony. Treat the failed migration as a P0 release blocker until
the ordered procedure and independent review are complete.

## Safety contract

- Never edit the protected migration. Its SHA-256 is
  `37bb36418f1accb884ed70b22a0e86a35fd1a61867729167751ee1328e74fbe4`.
- Never run `prisma migrate resolve` before backup, analysis, approved apply,
  immutable-receipt verification, and pre-deploy review.
- Never manually update `_prisma_migrations`. The recovery control does not
  modify or auto-resolve the Prisma ledger.
- Recovery deactivates every active clinic row in every ambiguous canonical
  phone group. It deletes nothing and selects no winner.
- Use a dedicated database owner session. `DATABASE_MIGRATION_PRINCIPAL` must
  exactly match `current_user`, `session_user`, and the owner of
  `ReceptionistClinic` and the receipt objects.
- Keep database URLs, dump paths, clinic/tenant IDs, raw phone numbers, and PHI
  out of tickets and command output. CLI output exposes counts and SHA-256
  evidence only. Owner-only database row receipts retain clinic/tenant resource
  identifiers plus canonical-phone hashes and must remain restricted evidence.

## 1. Stop and preserve

Stop release/deploy activity and receptionist traffic changes. Record the
incident/change ticket, approvers, commit SHA, database environment, and UTC
times in the restricted evidence system. Do not activate, delete, merge, or
pick a clinic destination while the ambiguity exists.

Create an encrypted, access-controlled PostgreSQL custom-format dump before
changing any destination row:

```sh
pg_dump --format=custom --no-owner --no-privileges \
  --file /restricted/recovery/before-reconciliation.dump \
  "$DATABASE_MIGRATION_URL"
# macOS/BSD:
shasum -a 256 /restricted/recovery/before-reconciliation.dump
# Linux equivalent: sha256sum /restricted/recovery/before-reconciliation.dump
pg_restore --list /restricted/recovery/before-reconciliation.dump >/dev/null
```

`pg_restore --list` proves only that the CLI can read the custom archive. It is
not a restore test. A DBA must separately restore this artifact into an
isolated, access-controlled database, run integrity checks, and record the UTC
test time and the SHA-256 of the approved restore-test attestation. The recovery
CLI verifies the local artifact digest and archive readability; it treats the
restore-test evidence as an operator attestation and does not independently
restore the database.

Prepare an owner-readable, mode-0600 metadata file with exactly these fields:

```json
{
  "schemaVersion": "carecommand-receptionist-reconciliation-backup-v1",
  "archiveFormat": "postgresql-custom",
  "backupIdSha256": "<64 lowercase hex characters>",
  "artifactSha256": "<independently calculated dump SHA-256>",
  "createdAt": "<ISO-8601 UTC timestamp>",
  "operatorRestoreTestAttestedAt": "<ISO-8601 UTC timestamp>",
  "operatorRestoreTestAttestationSha256": "<64 lowercase hex characters>"
}
```

Independently calculate the SHA-256 of the canonical JSON metadata. Do not put
the dump, metadata, URLs, or PHI in the repository.

## 2. Analyze without mutation

From the reviewed release commit, with only the owner connection exported:

```sh
export DATABASE_MIGRATION_PRINCIPAL='<exact database owner role>'
npm run db:receptionist-destination-recovery -- analyze
```

The output is bounded to invalid-phone count, collision-group count, ambiguous
active-row count, protected failed-migration count, plan SHA-256, and
`mutationCount: 0`. Review the counts against separately restricted DBA queries.
Do not proceed if any invalid E.164 row exists, if the observed scope is
unexpected, or if the plan changes during review.

## 3. Apply the reviewed plan

Two authorized reviewers must approve the deactivate-all scope, the backup and
restore-test attestation, and the exact plan SHA-256. Then export the evidence
without printing it:

```sh
export RECEPTIONIST_RECONCILIATION_ACK='DEACTIVATE_ALL_AMBIGUOUS_RECEPTIONIST_DESTINATIONS'
export RECEPTIONIST_RECONCILIATION_PLAN_SHA256='<reviewed analyze SHA-256>'
export RECEPTIONIST_RECONCILIATION_BACKUP_METADATA_PATH='/restricted/recovery/metadata.json'
export RECEPTIONIST_RECONCILIATION_BACKUP_ARTIFACT_PATH='/restricted/recovery/before-reconciliation.dump'
export RECEPTIONIST_RECONCILIATION_BACKUP_METADATA_SHA256='<reviewed canonical metadata SHA-256>'
npm run db:receptionist-destination-recovery -- apply
```

Apply uses a serializable transaction, transaction advisory lock, table lock,
fresh plan comparison, exact owner/receipt-shape checks, and immutable hashed
run/row receipts. Concurrent drift, invalid E.164, malformed receipt objects,
backup mismatch, or a changed plan rolls back all destination and receipt work.
A valid replay performs no new mutation and verifies the original receipt.

Run the pre-deploy gate and retain only its bounded result:

```sh
npm run db:receptionist-destination-preflight
```

It must report no invalid/colliding active destinations and a coherent completed
receipt for the unresolved failed attempt. PUBLIC, `app_rls`, and `app_platform`
must have no receipt-table/function access.

## 4. Explicit ledger resolution, then reviewed deploy

Only after Steps 1–3 pass, take the explicit, ticket-approved DBA action:

```sh
npx prisma migrate resolve --rolled-back 20260730143000_receptionist_configuration_integrity
```

Immediately re-run the destination preflight. Then run the normal reviewed
migration path, which runs destination and legacy-data preflights before Prisma:

```sh
npm run release:migrate
```

Verify the protected migration is finished, the destination unique index is
present, the later receipt-standardization migration is finished, all recovery
receipts remain coherent/immutable, and the application still shows ambiguous
destinations as inactive. A failed check is a stop condition; restore or roll
forward under the incident commander rather than editing migration history.

## 5. Controlled reactivation after recovery

Recovery intentionally leaves every ambiguous destination inactive. For each
canonical phone group, the clinic owner and telephony/provider administrator
must independently verify number ownership, routing, tenant, clinic, environment,
and provider configuration. Through the audited configuration workflow, an
authorized operator may then explicitly activate exactly one provider-verified
destination. Keep every competing row inactive. Never bulk-reactivate, infer a
winner from row age/ID, or activate directly in SQL.

Before pilot traffic, repeat unique-destination, signed inbound routing,
outbound-originating-number, kill-switch, human handoff, audit, and provider
contract checks. Managed backup retention, real restore evidence, vendor
agreements, privacy/legal approval, access review, incident response, and live
provider validation remain external release evidence—not conclusions produced
by this repository control.

## Severity and exit criteria

- **P0:** unresolved failed migration; invalid/colliding active destination;
  absent/incoherent receipt; unverified backup; owner/ACL/shape failure; or any
  attempted deployment before the ordered control completes.
- **P1:** missing independent approval, restore-test attestation, post-deploy
  evidence, provider ownership check, or pilot stop-path rehearsal.
- **P2:** evidence-linkage/documentation defect that does not weaken the P0/P1
  control. Correct it before release sign-off.

Exit requires P0/P1/P2 = 0 for this recovery scope plus separate release,
security, privacy, clinical-safety, provider, and business approval. Repository
tests demonstrate technical readiness only.
