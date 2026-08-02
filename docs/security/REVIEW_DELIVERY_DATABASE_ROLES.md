# Review delivery database-role runbook

Review-request provider I/O is split across two direct PostgreSQL `LOGIN`
principals. The worker login inherits only `app_worker`; the API webhook login
inherits only `app_webhook`. Neither principal may own any database or an object
in the CareCommand database, and neither may be a superuser, bypass RLS, create
databases/roles, replicate, inherit another role, accept inbound members, or
use `SET ROLE`.

This is deployment readiness guidance, not a compliance certification. Retain
the command result and the independent posture queries below as change-control
evidence; never retain URLs or passwords in tickets, logs, or screenshots.

## Preconditions

1. Back up the database and record the restore point/change ticket.
2. Apply the owning Prisma migrations with `DATABASE_MIGRATION_URL`. They create
   the passwordless `NOLOGIN` groups `app_worker` and `app_webhook` and their
   execute-only grants. Do not turn either group into a login.
3. Obtain a time-bounded direct PostgreSQL role-administrator URL from the
   infrastructure secret manager. A remote URL must use `sslmode=verify-full`;
   it must not contain `options=-c role=...` and
   must never be added to Render, an application `.env`, CI artifacts, or shell
   history. The administrator needs `CREATEROLE`, `pg_signal_backend`, and
   `SELECT` on `pg_catalog.pg_authid` (a time-bounded superuser satisfies these)
   so the provisioner can prove that quarantine actually removed the passwords.
4. PostgreSQL login roles are cluster-global. Use a database cluster/managed
   authentication boundary dedicated to this CareCommand environment, or have
   the database administrator connect to every database in the cluster and
   prove these exact names have no ownership, ACLs, default privileges, or role
   use outside this database. The current-database posture query cannot prove
   other-database object ACLs.
5. Generate two distinct 32+ character secrets and two distinct, non-reserved
   login names. Do not reuse the migration owner, runtime, platform, group-role,
   or provider credentials.

## Provision or rotate

In an approved administrative shell, expose these values through the secret
manager's environment injection (the placeholders below are names, not values):

```text
PROVISION_REVIEW_DELIVERY_ROLES=I_ACKNOWLEDGE_CLUSTER_ROLE_DDL
REVIEW_DELIVERY_ROLE_ADMIN_URL=<time-bounded direct admin URL>
REVIEW_WORKER_DB_LOGIN=<dedicated worker login>
REVIEW_WORKER_DB_PASSWORD=<generated worker secret>
REVIEW_WEBHOOK_DB_LOGIN=<dedicated webhook login>
REVIEW_WEBHOOK_DB_PASSWORD=<different generated webhook secret>
```

Run `npm run reputation:roles:provision`. The role/password change is
transactional and serialized; exact-session invalidation is a mandatory
post-commit phase because PostgreSQL password changes do not revoke sessions.
The command fails closed on unsafe existing attributes, ownership, arbitrary
membership, inbound members, shared identities, weak/shared secrets, missing or
unsafe group roles, or an indirect administrator connection. Membership is
created as inherited but `SET FALSE`, so application connections cannot switch
to the group role. Each login receives an exact marker containing the current
database OID and expected group. Rotation refuses a safe-looking existing role
without that marker or with a marker for another database/group; this prevents
the provisioning command from silently adopting a reused cluster-global name.

Immediately clear the administrative environment. Store only the two runtime
login secrets in the deployment secret manager. URL-encode login/password
components and require provider-approved TLS (prefer certificate verification):

```text
WORKER_DATABASE_URL=postgresql://<worker-login>:<secret>@<host>/<db>?sslmode=verify-full
WEBHOOK_DATABASE_URL=postgresql://<webhook-login>:<secret>@<host>/<db>?sslmode=verify-full
```

Never add `options=-c role=...` and never substitute a group role, migration
owner, database owner, or shared application login. Both dedicated URLs must
use the `postgres:`/`postgresql:` protocol and target the exact normalized host,
port, and database in `DATABASE_URL`. Only `application_name`,
`channel_binding`, `connect_timeout`, `sslcert`, `sslkey`, `sslmode`, and
`sslrootcert` query parameters are accepted; target overrides are rejected.

## Service wiring and verification

- API: `SERVICE_KIND=api`; set `WEBHOOK_DATABASE_URL`; do not set or require the
  worker URL.
- Worker: `SERVICE_KIND=worker`; set `WORKER_DATABASE_URL`; do not set or require
  the webhook URL.
- Local combined process only: `SERVICE_KIND=combined`; both direct URLs are
  required under pilot/enterprise posture.

`render.pilot.yaml` declares both secrets as `sync: false`, preventing a
repository value from becoming a credential. Before traffic, connect once with
each direct URL and retain redacted results from this query:

```sql
SELECT current_user, session_user, rolcanlogin, rolsuper, rolbypassrls,
       rolcreatedb, rolcreaterole, rolreplication, rolinherit
FROM pg_roles WHERE rolname = current_user;
SELECT parent.rolname, membership.admin_option,
       membership.inherit_option, membership.set_option
FROM pg_auth_members membership
JOIN pg_roles member ON member.oid = membership.member
JOIN pg_roles parent ON parent.oid = membership.roleid
WHERE member.rolname = current_user;
```

Expected: `current_user=session_user`; login/inherit true; every elevated flag
false; exactly one parent (`app_worker` or `app_webhook`); `admin_option=false`,
`inherit_option=true`, `set_option=false`. Also run the disposable acceptance
gate `npm run test:rls:behavior`. Application startup independently checks the
same attributes, all current-database public-object ownership, exact membership,
cross-membership, and inbound membership before provider work. It does not
claim to inspect ACLs or object ownership inside other databases; the dedicated
cluster/managed-auth precondition and database-bound marker cover that boundary.

Negative probes are release blockers: runtime/API cannot invoke worker
primitives, worker cannot invoke webhook primitives, both deny direct workflow
DML, missing tenant context denies execution, and spoofed GUCs do not grant a
different principal's authority.

## Rotation, rollback, and incident handling

For rotation, stage the two new secrets in the secret manager, run the same
provisioning command to rotate both passwords, update the two service URLs, and
restart API/worker promptly. After the transactional password/posture change,
the command materializes the exact PID set for those two login names in the
current database and terminates only that fixed set. It fails unless every PID
is gone. New sessions are not caught by a later volatile predicate, and other
databases/principals are untouched. The administrator therefore also needs
`pg_signal_backend` (or superuser) solely in the time-bounded provisioning
session. If primary termination fails, the command immediately changes both
roles to `NOLOGIN`, nulls both passwords, materializes the exact session set
again, and retries termination. The deployment remains failed and requires
supervised reprovisioning even when that quarantine succeeds. For that recovery,
generate two entirely fresh secrets and rerun the same acknowledged provisioning
command. It will restore `LOGIN` and both fresh passwords transactionally only
when each role has this database's exact management marker, `NOLOGIN`, a null
password, no unsafe attributes/ownership/inbound members, and exactly its one
inherited non-`SET`, non-admin group membership. It rejects every unmarked
`NOLOGIN` role and every `NOLOGIN` role that retains a password; do not manually
alter a quarantined role. Reconnect with both new direct credentials and repeat
the posture query before restarting traffic. If quarantine cannot be proven,
stop provider traffic and escalate to the database provider; never describe the
rotation as complete. Do not temporarily broaden application-role membership
to avoid a coordinated restart.

If posture or lifecycle verification fails, stop provider traffic and roll back
the application deployment. Do not grant ownership, `BYPASSRLS`, superuser,
`CREATEROLE`, extra memberships, or `SET ROLE`. For an unused newly created
login, an administrator may revoke its one group membership and drop that exact
login only after confirming it owns no objects and has no active sessions.
Never drop or rename `app_worker`/`app_webhook`, edit `_prisma_migrations`, or
place the migration/role-admin URL into an application service.
