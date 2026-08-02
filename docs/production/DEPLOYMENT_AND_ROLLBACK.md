# Deployment and Rollback

`render.pilot.yaml` is the canonical repository-owned pilot topology. The
legacy `render.yaml`, Vercel-only, Railway, and Docker Compose paths are demo or
developer profiles and must not be presented as full pilot production stacks.

## Repository-proven controls

- API, worker, and persistent no-eviction queue are separate services.
- Automatic deployment is disabled; release activation is an explicit action.
- Migrations run in an explicit isolated release job; the schema-owner secret is
  not present in the long-running API or worker environment.
- Runtime tenant, platform, and API provider-probe clients require separate
  principals. The migration owner, tenant runtime, platform runtime,
  `app_provider_probe`, `app_worker`, and `app_webhook` principals must be
  pairwise distinct while targeting the same protocol, host, port, database,
  and TLS policy. The worker receives neither the provider-probe credential nor
  the receptionist destination-recovery evidence key.
- Readiness checks include Postgres and Redis.
- Proxied deployments declare `INGRESS_MODE=trusted_proxy`; readiness fails
  until the operator supplies verified ingress CIDRs. The origin must also be
  network-isolated behind those proxies. Direct mode deliberately ignores all
  forwarded client-IP headers.
- The application fails boot when a pilot/enterprise profile uses development
  mode, loopback callbacks/origins, unprotected metrics, disabled queues, or a
  missing platform database plane.
- Selected Stripe, live Stedi, OpenAI, Claude, and Ollama Cloud modes fail boot
  when their required secrets or safe callback URLs are absent.

## Controlled staging deployment

1. Create an isolated non-production environment from `render.pilot.yaml`.
2. Supply all `sync:false` values through the provider secret manager. For an
   existing Blueprint, set newly added values manually before synchronization.
   Render generates independent shared roots for `INVENTORY_IDEMPOTENCY_KEYRING`
   and `INTEGRATION_FINGERPRINT_SECRET`; the application domain-separates and
   normalizes them to `v1:<canonical 32-byte base64url secret>` in memory. For
   non-Render deployments, supply independent values directly in that format.
   `RECEPTIONIST_RECONCILIATION_EVIDENCE_KEY` is API/release-job only and may be
   either a canonical `v1.<43-character base64url>` key or an independent
   high-entropy secret-manager root of at least 32 characters; one
   domain-separated canonical key is used by application HMACs and database
   trigger verification.
3. Confirm migration owner, tenant runtime, platform runtime, provider-probe,
   worker, and webhook connections use six pairwise-distinct principals and an
   identical database/TLS target. Follow
   `docs/runbooks/PROVIDER_PROBE_PROVISIONING.md` after migrations and keep the
   direct probe URL in API scope only. Set `SERVICE_KIND=api` for the API and
   `SERVICE_KIND=worker` for the worker. `CARECOMMAND_PROCESS_ROLE` is retired
   and causes boot to fail rather than being silently ignored.
4. From an isolated approved release job, run
   `RELEASE_MIGRATION_ACK=APPLY_REVIEWED_CARECOMMAND_MIGRATIONS npm run release:migrate`.
   Supply `DATABASE_MIGRATION_URL` and the expected non-runtime username in
   `DATABASE_MIGRATION_PRINCIPAL` only to that job, then remove them on completion.
   Tenant and platform runtime URLs are optional defense-in-depth comparisons and
   should not be copied into the release job solely for this check.
   The canonical wrapper rejects every unresolved migration-ledger row and every
   known rejected migration name/checksum before preflight mutation. On a truly
   empty schema it runs Prisma before the two post-migration preflights; on an
   existing ledger it runs destination and PartnerReport preflights before
   Prisma and re-proves both afterward. A successful candidate has exactly 121
   finished, non-rolled-back migrations including the six accepted release
   migrations from `20260802020000` through `20260802030000`.
5. Start the API and worker, then verify `/health/live`, `/health/ready`,
   `/health/integrations`, `/health/slo`, and protected metrics on both targets.
6. Run smoke, browser, RLS, webhook, worker retry, and PHI-canary tests against
   synthetic data only.
7. Capture deployment ID, image/commit SHA, migration version, provider modes,
   and approvers without copying credentials into evidence.

## Rollback contract

1. Stop new automated work through the application kill switches and pause
   queue consumers when duplicate external effects are possible.
2. Roll back the application image to the last accepted immutable tag.
3. Do not reverse database migrations automatically. Confirm backward schema
   compatibility or execute a separately reviewed forward repair.
4. Restart one API instance, validate readiness and login, then restore workers.
5. Verify patient lookup, scheduling, receptionist review, portal, payment
   reconciliation, audit creation, and queue drain using synthetic canaries.
6. Reopen traffic only after the named release, security, clinical, and
   operations approvers accept the evidence.

No deployment or rollback is performed merely by committing these controls.
