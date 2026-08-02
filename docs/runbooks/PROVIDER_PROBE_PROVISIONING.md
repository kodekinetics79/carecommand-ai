# Provider Probe Principal Provisioning and Rotation

`app_provider_probe` is a direct-login, function-only database principal used by
the API to append durable provider reachability attestations. It is not the API
tenant role, platform role, or migration owner. Migrations create the role with
no password; no password or usable URL is stored in source control.

## Preconditions

1. Apply the reviewed migrations as the schema owner.
2. Generate a unique password of at least 32 high-entropy characters in the
   production secret manager. Do not place it in shell history, tickets, logs,
   Render Blueprint source, or `.env` files committed to Git.
3. Build `PROVIDER_PROBE_DATABASE_URL` as a direct URL whose username is exactly
   `app_provider_probe`. It must target the same host, port, and database as
   `DATABASE_MIGRATION_URL` and must not contain `options=-c role=...`.
4. Put the URL only in the API service secret scope. Workers do not need it.

## Rotate or initially activate

Provide secrets to a protected one-shot release shell, then run:

```sh
PROVIDER_PROBE_PROVISION_ACTION=rotate \
PROVIDER_PROBE_PROVISION_ACK=ROTATE_OR_DISABLE_PROVIDER_PROBE_CREDENTIAL \
npm run provider-probe:provision
```

The command validates the migration-owner identity and role posture, rotates the
password, terminates only exact `app_provider_probe` sessions in the named
database, opens a direct `session_user=app_provider_probe` connection using the
new credential, verifies the function-only boundary, and rechecks posture. It
never prints the URL or password. If direct verification fails after rotation,
it automatically sets the role password to NULL and terminates exact-role
sessions again before returning an error.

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
Then disable direct login by clearing the database password and terminating only
direct `app_provider_probe` sessions in the named database:

```sh
PROVIDER_PROBE_PROVISION_ACTION=disable \
PROVIDER_PROBE_PROVISION_ACK=ROTATE_OR_DISABLE_PROVIDER_PROBE_CREDENTIAL \
npm run provider-probe:provision
```

Supplying the old `PROVIDER_PROBE_DATABASE_URL` to this one-shot command is
recommended: after clearing the password and terminating exact-role sessions,
the command also proves that the old URL can no longer open a new connection.
It never prints that URL. This does not delete immutable attestation evidence.
The API fails provider-test writes closed until a newly generated credential is
rotated and verified. Never restore an old password after suspected disclosure;
generate a new secret.
