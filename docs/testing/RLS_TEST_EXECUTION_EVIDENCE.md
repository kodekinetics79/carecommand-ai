# RLS Test Execution Evidence

## Catalog snapshot

Evidence was generated against a disposable local PostgreSQL database after all 64 migrations were applied. The verification connection assumed the real restricted `app_rls` role. No production database was accessed or changed.

| Measure | Result |
|---|---:|
| Application tables | 127 |
| Prisma migration-metadata tables (tracked separately) | 1 |
| Tenant/PHI protected tables | 119 |
| RLS enabled | 119 / 119 |
| FORCE RLS enabled | 119 / 119 |
| Explicit application-table RLS exemptions | 8 |
| PostgreSQL policies | 471 |
| Public views/materialized views | 0 |
| Protected tables owned by runtime role | 0 |
| Runtime superuser / BYPASSRLS | false / false |
| Full per-table CRUD evidence pending | 118 |
| Runtime privilege mismatches | 4 |

## Commands and results

| Command | Result |
|---|---|
| `DATABASE_URL=<restricted-app_rls> npm run rls:docs` | Expected FAIL (exit 1); generated the complete catalog matrix and exposed four excessive-privilege defects |
| `DATABASE_URL=<restricted-app_rls> npm run rls:verify` | Expected FAIL (exit 1): `PlatformAuditEvent` has SELECT/INSERT; `PlatformConfig`, `PlatformIntegration`, and `PlatformUser` have CRUD; all four expect no `app_rls` privilege |
| `npx vitest run server/test/rlsCatalog.integration.test.ts server/test/rls.test.ts` | PASS; 2 files, 12 tests |
| `npx vitest run server/test/tenantContext.integration.test.ts server/test/rlsPoolIsolation.integration.test.ts` | PASS; 2 files, 9 tests using restricted runtime plus separate owner fixture connection |
| Connected-care and E2E focused regression | PASS; 11 tests, including the narrow device-webhook verifier path |
| `npm run api:typecheck` | PASS |
| `npx eslint server/scripts/verifyRlsCatalog.ts` | PASS |
| `git diff --check` | PASS |

The CI workflow now runs `npm run rls:verify` after migrations using a direct `app_rls` connection. It is intentionally red while the four excessive platform-control privileges remain. The main RLS execution migrated the shared local development database; catalog and clean-deploy evidence was also reproduced in disposable databases that were removed afterward.

## Interpretation

The PostgreSQL RLS policy structure is complete for 119 protected tables, but the database-isolation gate is **NO-GO** because the tenant runtime role still has excessive access to four platform control-plane tables. Full same/cross-tenant CRUD fixtures for 118 protected tables, first-inbound Retell bootstrap, and complete support workflow evidence also remain open. This document does not claim HIPAA, SOC 2, or GDPR certification.
