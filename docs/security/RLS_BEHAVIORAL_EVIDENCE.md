# RLS Behavioral Evidence

Date: 2026-07-31
Scope: clean disposable PostgreSQL database, synthetic fixtures, restricted `app_rls` runtime.

<!-- CURRENT_RELEASE_EVIDENCE date=2026-07-31; evidence_status=REGENERATION_REQUIRED; binding=tested_tree_sha256_in_machine_manifest; migrations=88; application_tables=139; metadata_tables=1; protected=131; exemptions=8; rls_enabled=131; rls_forced=131; policies=544; direct_adapters=130; function_only=1; behavior=1052; tenant_fks=123; indexes=154; prisma_diff_indexes=137; test_files=118; tests=2165; prod_vulnerabilities=0; signed_packages=624; attestations=209 -->

## Verdict

PASS for all 131 protected tables after all 88 migrations. The runtime role is neither
superuser nor BYPASSRLS and owns no protected table. Structural coverage is 130 direct
behavioral adapters plus one protected function-only table; function-only does not mean
untested or exempt.

## Executed semantics

- same-tenant operations succeed only to each table's granted mutation shape;
- cross-tenant, no-context, inactive-context, and tenant-relationship violations fail;
- append-only, read-only, mutable-without-delete, and function-owned evidence tables deny
  disallowed direct mutations;
- callback evidence verifies tenant binding, exact replay, collision denial, and immutable
  provider evidence;
- public ingress resolves tenant context only after signed, unambiguous mapping;
- transaction-local context is cleared before connection-pool reuse.

The restricted-role run passes 1,052 assertions. Prisma nested syntax is outside a
database-only harness; its security-relevant FK/reassignment effects are exercised at the
database boundary and application integration tests remain responsible for API semantics.

The disposable runner validates a local/private target, creates a generated database name,
applies 88 migrations as owner, executes as the restricted role, and drops the database even
after a failed child operation. No deployed database or real PHI is evidence here.
