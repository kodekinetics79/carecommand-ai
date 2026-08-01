# RLS Test Execution Evidence

Date: 2026-07-31
Scope: disposable local PostgreSQL databases, restricted local roles, and synthetic data only.

<!-- CURRENT_RELEASE_EVIDENCE date=2026-07-31; evidence_status=REGENERATION_REQUIRED; binding=tested_tree_sha256_in_machine_manifest; migrations=88; application_tables=139; metadata_tables=1; protected=131; exemptions=8; rls_enabled=131; rls_forced=131; policies=544; direct_adapters=130; function_only=1; behavior=1052; tenant_fks=123; indexes=154; prisma_diff_indexes=137; test_files=118; tests=2165; prod_vulnerabilities=0; signed_packages=624; attestations=209 -->

## Current catalog and behavior

| Measure | Result |
|---|---:|
| Migrations applied | 88 |
| Application / Prisma metadata tables | 139 / 1 |
| Tenant/PHI protected / explicit exemptions | 131 / 8 |
| RLS enabled / forced | 131 / 131 |
| PostgreSQL policies | 544 |
| Protected direct adapters / function-only protected tables | 130 / 1 |
| Behavioral assertions | 1,052 / 1,052 passing |
| Composite tenant FKs | 123 |
| Managed / Prisma-diff-visible managed indexes | 154 / 137 |
| `app_rls` superuser / BYPASSRLS / protected-table owner | false / false / 0 |

`npm run rls:verify`, the disposable behavioral command, database lifecycle, and Prisma
drift guard pass. Unknown/no tenant context fails closed. The platform plane uses its
separate least-privilege role. Pool-reuse and narrow public-ingress tests prevent tenant
context inheritance or caller-selected tenant bypass.

This is local engineering evidence, not deployed-topology proof or compliance certification.
