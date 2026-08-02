# Initial platform owner provisioning

The platform owner is not created at API startup and is not part of `npm run
db:seed`. That seed command is reserved for explicitly confirmed disposable
synthetic databases.

Provision the first operator only after release migrations and platform-plane
RLS/privilege verification pass. Use the same reviewed release artifact that
will run the API, configure the dedicated `PLATFORM_DATABASE_URL` principal,
and set `PLATFORM_OWNER_EMAIL`, `PLATFORM_OWNER_NAME`, and a unique password in
the deployment secret manager. Do not put the password in a shell command,
ticket, or source-controlled file.

Run the explicit one-shot command from an audited administrative session:

```sh
NODE_ENV=production npm run platform:owner:provision -- --ack=CREATE_INITIAL_PLATFORM_OWNER
```

The command fails before database work when acknowledgement or required
configuration is missing, when E2E mode is enabled, when the legacy platform
token is enabled in production, or when the dedicated platform database
principal is absent. Creation and `platform.owner.seeded` audit evidence commit
atomically. Re-running is accepted as idempotent only when that canonical email
resolves to exactly one active `PLATFORM_OWNER`, the supplied password verifies
against its stored credential, and exactly one versioned seed audit record
binds the identity to its canonical email hash. Support-role, disabled,
wrong-password, auditless, ambiguous, or non-canonical collision rows fail
closed with a nonzero exit. If a different owner already exists, the command
refuses to create another initial owner.

After the command reports `created`, remove the bootstrap password variables
from the runtime environment, sign in through `/platform/login`, enroll MFA,
and verify the login/logout audit events. Never use this command to create
additional operators; an authenticated platform owner must create those through
the audited Platform Operators workflow.
