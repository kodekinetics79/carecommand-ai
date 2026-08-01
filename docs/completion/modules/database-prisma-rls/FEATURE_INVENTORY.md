# M23 Database, Prisma and Row-Level Security — Feature Inventory

Date: 2026-07-31. Pod: Database Council Pod. External managed-environment evidence is separate.

<!-- CURRENT_RELEASE_EVIDENCE date=2026-07-31; evidence_status=REGENERATION_REQUIRED; binding=tested_tree_sha256_in_machine_manifest; migrations=88; application_tables=139; metadata_tables=1; protected=131; exemptions=8; rls_enabled=131; rls_forced=131; policies=544; direct_adapters=130; function_only=1; behavior=1052; tenant_fks=123; indexes=154; prisma_diff_indexes=137; test_files=118; tests=2165; prod_vulnerabilities=0; signed_packages=624; attestations=209 -->

| ID | Feature | Current repository evidence | Status |
|---|---|---|---|
| M23-F01 | Migration lifecycle | Disposable clean/upgrade lifecycle passes all 88 migrations with separate owner/runtime roles | COMPLETE locally |
| M23-F02 | Tenant runtime role | `app_rls` is non-superuser, non-BYPASSRLS, owns zero protected tables, and fails closed | COMPLETE locally |
| M23-F03 | Platform database plane | Separate least-privilege `app_platform` plane and negative tenant-role probes pass | COMPLETE locally |
| M23-F04 | RLS policy catalog | 131 protected and eight exempt application tables; ENABLE+FORCE 131/131; 544 policies | COMPLETE locally |
| M23-F05 | Behavioral RLS | 130 direct adapters plus one function-only protected table; 1,052/1,052 assertions | COMPLETE locally |
| M23-F06 | Tenant relationship integrity | 123 composite tenant FKs; callback tenant binding included | COMPLETE locally |
| M23-F07 | Prisma drift guard | 154 managed indexes, of which 137 are visible to Prisma diff; unexpected drift fails | COMPLETE locally |
| M23-F08 | Backup/restore integrity | Local lifecycle is evidence; managed encrypted restore, RPO/RTO, and deployed role checks remain | EXTERNAL BLOCKED |

This inventory is local engineering evidence, not HIPAA/SOC 2/GDPR certification.
