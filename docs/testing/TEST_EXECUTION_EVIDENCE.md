# Test Execution Evidence

Date: 2026-07-30  
Environment: local macOS workspace; Node 24; PostgreSQL 17 and Redis 7 in Docker; synthetic/demo data only. No production system or real PHI was accessed.

## Baseline

| Command | Result |
|---|---|
| `npm run check` | PASS: Prisma validation, server typecheck, ESLint, TypeScript build and Vite production build |
| `npm test` | PASS: 53 files, 301 tests |
| `npx prisma migrate status` | PASS: 59 migrations, development schema up to date |
| `npm run test:e2e` | FAIL before application tests: configured web port 4173 already occupied by unrelated local app |
| `npm audit --omit=dev --audit-level=high` | FAIL: 2 high React Router findings |
| `npm audit signatures` | PASS: 576 registry signatures verified; 193 packages with attestations |

## Focused remediation evidence

| Command | Result |
|---|---|
| `npx vitest run server/test/authSession.integration.test.ts server/test/monitoringAlertRbac.integration.test.ts server/test/frontendTranslationPrivacy.test.ts` | PASS: 3 files, 9 tests |
| `npx vitest run server/test/receptionistP0Reliability.unit.test.ts server/test/receptionistOutboundCompliance.unit.test.ts server/test/receptionistSafety.integration.test.ts server/test/receptionistOutboundTargets.integration.test.ts server/test/receptionistBooking.integration.test.ts server/test/receptionistSecurity.integration.test.ts` | PASS: 6 files, 37 tests |
| `npm run api:typecheck` | PASS in specialist lanes |
| `npm run lint` | PASS in specialist lanes |
| `git diff --check` | PASS at baseline and focused checkpoints |

## Clean migration and backup/restore drill

Two isolated databases were created solely for this drill. The working development database was not modified.

1. Created `cc_release_source_20260730`.
2. Ran all 59 migrations using `prisma migrate deploy` — PASS.
3. Seeded synthetic application data — PASS.
4. Created a PostgreSQL custom-format dump.
5. Restored into clean `cc_release_restore_20260730` — PASS.
6. Verified: 59 completed migrations, 1 tenant, 23 users, 12 patients, 19 appointments, zero orphan patients.
7. Started the application against the restored database through Fastify injection: readiness 200; seeded OWNER login 200 with an issued access token.
8. Catalog check after restore confirmed only 6 forced-RLS tables; restore success does not close the RLS release blocker.
9. Dropped both temporary databases. The synthetic dump was moved to Trash and is recoverable until Trash is emptied.

## Final checkpoint

| Command / probe | Result |
|---|---|
| `npm run test:e2e` | PASS: 4/4 production-style Chromium journeys across desktop and Pixel 7 profiles (23.7s) |
| `npm run check` | PASS: Prisma validation, server typecheck, ESLint, TypeScript build and Vite production build |
| `npm test` | PASS: 57 files, 318 tests |
| `npx prisma migrate status` | PASS: 59 migrations; database schema up to date |
| `npm run rls:verify` | PASS for runtime-role posture only: `app_rls` is non-superuser and cannot bypass RLS; this does not close incomplete table coverage |
| `npm audit --omit=dev --audit-level=high` | FAIL: 2 high React Router RSC-mode findings; formal exception or upstream fix required |
| `npm audit signatures` | PASS: 576 registry signatures; 193 attestations |
| Local API probe on port 3211 | PASS: readiness 200; seeded OWNER login 200/authenticated |
| `git diff --check` | PASS |

## Full backend regression checkpoint

| Command | Result |
|---|---|
| `npm test` | PASS checkpoints: 56 files / 315 tests, then 57 files / 318 tests after session-concurrency and CORS regressions |

## RLS completion checkpoint

This checkpoint supersedes the earlier 59-migration/6-table RLS snapshot above. All runs used local synthetic data; no production database or real PHI was accessed.

| Command / probe | Result |
|---|---|
| Clean disposable database: `prisma migrate deploy` + seed | PASS: all 64 migrations, seed, 127 application tables and 1 tenant |
| Catalog snapshot | 119/119 protected tables have ENABLE + FORCE RLS; 471 policies; 8 explicit exemptions; 0 public views |
| `npx vitest run server/test/rls.test.ts server/test/rlsCatalog.integration.test.ts server/test/rlsPoolIsolation.integration.test.ts server/test/tenantContext.integration.test.ts` | PASS: 4 files, 21 tests |
| Full Vitest regression, repeated | PASS twice: 168 suites, 340/340 tests, 0 failed or pending |
| Receptionist focused suite | PASS: 11 files, 54 tests |
| Connected-care plus simulation | PASS: 2 files, 11 tests |
| Money and payment focused suites | PASS: 23 tests |
| `npm run test:e2e` | PASS: 4/4 desktop and Pixel 7 journeys (23.0s) |
| `npm run check` | PASS: Prisma validation, server typecheck, ESLint, TypeScript and production build |
| `npm run rls:verify` | Expected FAIL: four excessive platform-control privileges remain on `app_rls` |
| Prisma schema diff with `--exit-code` | FAIL (exit 2): schema proposes removing 120 composite tenant foreign keys and 144 indexes |
| Local test-data teardown probe | FAIL: append-only `AuditEvent` trigger blocks tenant cascade; local database has 8,030 synthetic tenants; no broad cleanup performed |
