# Prisma drift guard for tenant-integrity objects

<!-- CURRENT_RELEASE_EVIDENCE date=2026-07-31; evidence_status=REGENERATION_REQUIRED; binding=tested_tree_sha256_in_machine_manifest; migrations=88; application_tables=139; metadata_tables=1; protected=131; exemptions=8; rls_enabled=131; rls_forced=131; policies=544; direct_adapters=130; function_only=1; behavior=1052; tenant_fks=123; indexes=154; prisma_diff_indexes=137; test_files=118; tests=2165; prod_vulnerabilities=0; signed_packages=624; attestations=209 -->

Current as of 2026-07-31: the repository manifest protects **123** validated
`rls_fk_*` composite tenant foreign keys and **154** managed indexes. Of those indexes,
**137** are intentionally visible in Prisma diff output; 17 are structurally represented
in the Prisma schema and therefore do not appear as drops.

These objects are SQL-owned because Prisma cannot safely express every additional
`("tenantId", id)` enforcement relationship alongside the legacy ID relation without a
destructive rewrite. Prisma remains authoritative for models and ordinary indexes;
`TENANT_INTEGRITY_MANIFEST` is authoritative for this additional database layer.

## Guarded invariants

`server/modules/platform/prismaDriftGuard.ts` and `verify:prisma-drift` enforce:

- exactly 123 managed composite tenant foreign keys;
- 123 matching child indexes and 31 shared parent unique indexes (154 total);
- validation state and tenant-leading child/parent key shape;
- exactly 137 migration-managed indexes in Prisma diff output;
- failure on any unexpected destructive statement.

Use a disposable database and a separate migration owner for every candidate diff. Never
apply an unreviewed `prisma migrate dev` result to shared or production data. A legitimate
tenant relationship change requires an additive migration, matching manifest change,
fresh drift/lifecycle/RLS evidence, and an updated release receipt.

This is repository and disposable-database engineering evidence, not deployed-topology
or backup/restore proof.
