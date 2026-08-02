# Provider Probe Principal Provisioning and Rotation

`app_provider_probe` is a direct-login, function-only database principal used by
the API to append durable provider reachability attestations. It is not the API
tenant role, platform role, or migration owner. The migration creates and leaves
the role as `NOLOGIN PASSWORD NULL` while granting only the append function.
No password or usable URL is stored in source control. `NOLOGIN` is mandatory:
a NULL password alone does not prevent trust, peer, or certificate login.

PostgreSQL roles, passwords, and login attributes are cluster-global. Migration
`20260802023000_m18_provider_attestation_boundary` therefore rejects **every**
preexisting `app_provider_probe` role before creating target-database objects or
granting privileges. It does not clear the existing password, terminate its
sessions, revoke its other-database privileges, or otherwise guess that the
principal is safe to reuse. This is an intentional deployment stop.

## Preconditions

1. Before applying migrations, a cluster administrator must confirm that
   `app_provider_probe` does not already exist. If it exists, inventory its
   authentication rules, active sessions, memberships, ownership, and grants in
   **every database**. Coordinate removal only when that inventory proves the
   role is unused. Never drop, rename, clear the password, or terminate sessions
   merely to bypass the migration guard.
2. Apply the reviewed migrations as the schema owner. Confirm the newly created
   role has `NOLOGIN`, a NULL password, no memberships, and no active sessions.
3. Generate a unique password of at least 32 high-entropy characters in the
   production secret manager. Do not place it in shell history, tickets, logs,
   Render Blueprint source, or `.env` files committed to Git.
4. Build `PROVIDER_PROBE_DATABASE_URL` as a direct URL whose username is exactly
   `app_provider_probe`. It must target the same host, port, and database as
   `DATABASE_MIGRATION_URL` and must not contain `options=-c role=...`.
5. Put the URL only in the API service secret scope. Workers do not need it.

## Database CONNECT scope

The fixed role name and password are cluster-global, while `CONNECT` and object
privileges are database-local. PostgreSQL grants `CONNECT` to `PUBLIC` on new
databases by default and has no per-role `DENY`, so granting or revoking CONNECT
only in the CareCommand database cannot reliably prevent this role from opening
a session to another database that still grants PUBLIC CONNECT. CONNECT alone
does not grant schema, table, or function access, but it is still an unnecessary
authentication surface.

Use a dedicated CareCommand PostgreSQL cluster or enforce a database-and-user
specific `pg_hba.conf`/managed-provider equivalent that permits
`app_provider_probe` only for the named CareCommand database. Do not apply this
migration to a second database in the same cluster: it will reject the existing
role rather than couple both databases to one credential. The provisioning
command intentionally terminates exact-role sessions only in its validated
target database; it will not disrupt sessions belonging to other databases.

For release evidence, run the destructive verifier only against an otherwise
empty disposable local PostgreSQL 18 cluster whose administrative database is
`postgres`:

```sh
PROVIDER_PROBE_MIGRATION_SAFETY_ACK=RUN_ON_EMPTY_LOCAL_POSTGRES_18_CLUSTER \
PROVIDER_PROBE_TEST_AUTH_MODE=password \
DATABASE_MIGRATION_URL=postgresql://...@127.0.0.1:PORT/postgres \
npm run verify:provider-probe-migration-safety
```

The verifier refuses non-loopback endpoints, non-PostgreSQL-18 servers, any
existing non-template database, and any reserved application role. It exercises
and removes only uniquely prefixed test databases and reserved test roles. Run
it once with password authentication and again on a separate PostgreSQL 18
cluster configured for trust authentication using
`PROVIDER_PROBE_TEST_AUTH_MODE=trust`; the latter proves `NOLOGIN` blocks the
otherwise password-independent authentication path before activation and after
disable. Before migrations, the verifier also authenticates a preexisting
`LOGIN` canary with a deliberately wrong password: trust mode must accept it and
password mode must reject it. This prevents a password-authenticated cluster
from being mislabeled as trust evidence.

## Unshipped migration rejection and retry

The provider-boundary migration checksum changed during pre-release rejection
remediation and has never been approved for deployment. The canonical
`npm run db:deploy` wrapper checks the migration ledger before either the legacy
preflight or Prisma runs. It rejects every unresolved migration row, the legacy
`20260801150000_reputation_lifecycle_integrity` name, the retired
`20260802020000_m18_inventory_integration_hardening` name and any
accepted release-name row whose checksum differs from the current source, even
if that row was marked rolled back. Quarantine and rebuild any target touched by
those rejected candidates; do not edit its ledger, rename migration folders, or
auto-resolve it.

When the **current** migration intentionally rejects a preexisting role, Prisma
records one failed current-checksum attempt, while all preceding 118 migrations
remain applied and no provider-attestation table, function, or grant is created.
After a DBA has completed the cross-database inventory above and explicitly
removed the unused role, the release operator may mark only that exact failed
attempt rolled back and retry the same canonical deploy:

```sh
DATABASE_URL="$DATABASE_MIGRATION_URL" npx prisma migrate resolve \
  --rolled-back 20260802023000_m18_provider_attestation_boundary
npm run db:deploy
```

This is a reviewed recovery step, not behavior embedded in the deployment
wrapper. In this candidate, 118 migrations precede the provider boundary and a
successful canonical retry completes all 121 accepted migrations. Confirm the
prior current-checksum attempt is marked rolled back and the newly created probe
role still has `NOLOGIN` and a NULL password before credential provisioning.

## Rotate or initially activate

Provide secrets to a protected one-shot release shell, then run:

```sh
PROVIDER_PROBE_PROVISION_ACTION=rotate \
PROVIDER_PROBE_PROVISION_ACK=ROTATE_OR_DISABLE_PROVIDER_PROBE_CREDENTIAL \
npm run provider-probe:provision
```

The command validates the migration-owner identity and non-login role posture,
then runs a serialized, staged fail-safe transition: one atomic `ALTER ROLE`
sets `NOLOGIN PASSWORD NULL`, exact `app_provider_probe` sessions in the named
database are terminated, and a second atomic `ALTER ROLE` sets `LOGIN` with the
fresh password. It rechecks the active posture, opens a direct
`session_user=app_provider_probe` connection, verifies the function-only
boundary, and rechecks posture again. It never prints the URL or password. If
any rotation step fails, it restores `NOLOGIN PASSWORD NULL` and terminates
exact target-database sessions before returning an error.

Store the already-prepared URL as the API's `PROVIDER_PROBE_DATABASE_URL`, deploy
the API, run a non-production provider connection test, and confirm a pending
plus terminal `IntegrationVerificationAttestation` pair. A successful rotation
has already terminated old pooled probe connections; restart the API after
updating the secret so it immediately establishes pools with the new URL.

## Read-only verification

```sh
PROVIDER_PROBE_PROVISION_ACTION=verify npm run provider-probe:provision
```

This requires both URLs but no mutation acknowledgement. Run it after database
restore, role changes, credential rotation, and before a pilot activation.

## Rollback / emergency disable

First remove `PROVIDER_PROBE_DATABASE_URL` from the API and stop provider tests.
Then disable direct login by atomically setting `NOLOGIN PASSWORD NULL` and
terminating only direct `app_provider_probe` sessions in the named database:

```sh
PROVIDER_PROBE_PROVISION_ACTION=disable \
PROVIDER_PROBE_PROVISION_ACK=ROTATE_OR_DISABLE_PROVIDER_PROBE_CREDENTIAL \
npm run provider-probe:provision
```

Supplying the old `PROVIDER_PROBE_DATABASE_URL` to this one-shot command is
recommended: after enforcing `NOLOGIN PASSWORD NULL` and terminating exact-role sessions,
the command also proves that the old URL can no longer open a new connection.
It never prints that URL. This does not delete immutable attestation evidence.
The API fails provider-test writes closed until a newly generated credential is
rotated and verified. Never restore an old password after suspected disclosure;
generate a new secret.
