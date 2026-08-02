# Receptionist Destination Failed-Migration Recovery

This is the fail-closed DBA procedure for any historical attempt of
`20260730143000_receptionist_configuration_integrity` whose log contains
`receptionist_destination_invalid_e164` or
`receptionist_destination_duplicate_active`. Rolled-back or otherwise resolved
attempts remain in scope. This control does not authorize release, certify
HIPAA/SOC 2/GDPR compliance, select a routing winner, or activate telephony.

## Safety contract

- Do not edit the protected migration. Its SHA-256 is
  `37bb36418f1accb884ed70b22a0e86a35fd1a61867729167751ee1328e74fbe4`.
- Do not resolve the Prisma ledger until source-bound backup verification,
  approved recovery, receipt verification, and independent review pass.
- Do not manually edit `_prisma_migrations` or destination rows.
- Use the exact database-owner principal. Runtime principals cannot run this
  workflow or access its five private evidence tables/functions.
- The first historical hazard opens a durable recovery epoch. Destination and
  activation mutations are blocked until the protected migration completes,
  except for the exact evidence-bound recovery transitions.
- CLI output is bounded. Keep URLs, dump/fix paths, IDs, raw phone numbers, and
  PHI out of tickets, terminals, and source control.

Generate a canonical versioned evidence key from 32 random bytes and store it
only in the approved secret manager. Repeated, non-canonical, or low-diversity
values are rejected.

```sh
export RECEPTIONIST_RECONCILIATION_EVIDENCE_KEY="v1.$(openssl rand -base64 32 | tr '+/' '-_' | tr -d '=\n')"
export DATABASE_MIGRATION_PRINCIPAL='<exact database owner role>'
```

An independent high-entropy secret-manager root of at least 32 characters is
also accepted. The release path deterministically domain-separates it into the
same canonical `v1.<base64url>` key used for both HMAC generation and database
trigger verification; do not reuse another application or provider secret.

## 1. Analyze without mutation

Stop deploy and receptionist destination changes, then run:

```sh
npm run db:receptionist-destination-recovery -- analyze
```

Review the bounded invalid-row, collision-group, ambiguous-row, full historical
hazard-attempt, and plan SHA-256 values. `mutationCount` must be zero. The plan
uses keyed HMAC evidence, not plain phone hashes.

If invalid E.164 rows exist, two authorized reviewers must prepare a regular,
owner-matched mode-0600 JSON file covering the exact invalid clinic IDs once:

```json
[
  { "clinicId": "<reviewed UUID>", "replacementE164": "+12025550123" }
]
```

Every replacement must be a canonical E.164 value and unique within the file.
Do not invent placeholder destinations. The raw file is read only during the
owner workflow; persisted authority retains keyed old/new phone HMACs.

## 2. Create and verify the exact-target backup

Provision a distinct, pre-existing, truly empty restore database on the same
PostgreSQL server version. It must contain no non-system schema, user object, or
non-default extension. Choose a new restricted artifact path that does not yet
exist, then run:

```sh
export RECEPTIONIST_RECONCILIATION_BACKUP_ARTIFACT_PATH='/restricted/recovery/before-reconciliation.dump'
export RECEPTIONIST_RECONCILIATION_RESTORE_DATABASE_URL='<distinct empty owner URL>'
export RECEPTIONIST_RECONCILIATION_BACKUP_VERIFY_ACK='CREATE_RESTORE_AND_VERIFY_EXACT_TARGET_BACKUP'
# Required only when analyze reported invalid E.164 rows:
export RECEPTIONIST_RECONCILIATION_INVALID_E164_FIXES_PATH='/restricted/recovery/invalid-e164-fixes.json'
npm run db:receptionist-destination-recovery -- backup-verify
```

The tool creates a random, immutable target/plan/history/fix binding under the
recovery lock, runs `pg_dump` itself against the exact migration URL, restores
that custom archive, and verifies the restored database identity, binding,
plan, full hazard history, and invalid-repair authority. It then seals the
artifact hash and database-clock time in immutable evidence. Operator-supplied
metadata or timestamps are not trusted. Failed or expired binding attempts stay
immutable; a retry creates a new binding.

Managed retention, encryption, access review, and an independent restore drill
remain required external release evidence.

## 3. Apply the exact reviewed plan

```sh
export RECEPTIONIST_RECONCILIATION_ACK='DEACTIVATE_ALL_AMBIGUOUS_RECEPTIONIST_DESTINATIONS'
export RECEPTIONIST_RECONCILIATION_PLAN_SHA256='<reviewed analyze SHA-256>'
# Keep the artifact and, when applicable, fix-file variables from Step 2.
npm run db:receptionist-destination-recovery -- apply
npm run db:receptionist-destination-preflight
```

Apply uses a serializable transaction, advisory lock, table lock, current-plan
comparison, exact owner/schema/constraint/trigger/function/ACL checks, artifact
verification, and immutable relational receipts. It deactivates every active
row in each ambiguous group. For invalid rows it permits only the approved
phone replacement plus deactivation, with all other fields unchanged. No row is
deleted and no routing winner is selected. Concurrent execution yields one
mutation and one receipt-verified replay.

Predeploy must pass after recovery, after ledger resolution, and after deploy.
It validates receipts for the full historical hazard set even when attempts are
rolled back or resolved. A same-named weak object or arbitrary/effective-owner
grantee is a stop condition and is not silently repaired.

PostgreSQL 18 also publishes `NOT NULL` declarations in `pg_constraint` with
constraint type `n`. Recovery shape checks exclude only that duplicated catalog
representation from their structural constraint signatures; they continue to
verify every column's exact nullability through `pg_attribute.attnotnull` and
still require the exact check, primary-key, unique, and foreign-key constraints.
The destructive verifier exercises both the PostgreSQL 18 catalog form and
same-named structural-constraint tampering before this gate may pass.

## 4. Explicit ledger resolution and reviewed deploy

Only after Steps 1–3 and independent review pass:

```sh
npx prisma migrate resolve --rolled-back 20260730143000_receptionist_configuration_integrity
npm run db:receptionist-destination-preflight
export RELEASE_MIGRATION_ACK='APPLY_REVIEWED_CARECOMMAND_MIGRATIONS'
npm run release:migrate
npm run db:receptionist-destination-preflight
```

The release wrapper is required to be safe on an empty database and idempotent
after all migrations are applied. Verify the protected migration is finished,
its partial unique index exists, all five recovery evidence objects remain
owner-only and immutable, and the reconciled destinations remain inactive.

## 5. Controlled reactivation

Recovery intentionally leaves ambiguous/repaired destinations inactive. The
clinic owner and telephony administrator must independently verify number
ownership, tenant/clinic routing, environment, and provider configuration.
Reactivate at most one verified destination per canonical group through the
audited application workflow. Never bulk-reactivate or use direct SQL.

Before pilot traffic, repeat signed inbound routing, outbound originating
number, booking, notes/data capture, consent, kill switch, human handoff, audit,
and provider-contract tests. Legal/privacy, clinical-safety, security, vendor,
backup, incident-response, and business approvals remain external gates.

## Exit criteria

P0 includes unresolved or historically unreceipted hazards, remaining invalid
or colliding destinations, stale/unverified backup evidence, owner/ACL/shape
failure, raw evidence leakage, or bypass of the recovery epoch. Exit requires
P0/P1/P2 = 0 for this scope and separate release approvals. Repository tests
demonstrate technical behavior only; they do not certify compliance.
