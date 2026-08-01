# Release Readiness Report

Date: 2026-07-31
Scope: local repository and disposable local databases using synthetic data only.

<!-- CURRENT_RELEASE_EVIDENCE date=2026-07-31; evidence_status=REGENERATION_REQUIRED; binding=tested_tree_sha256_in_machine_manifest; migrations=88; application_tables=139; metadata_tables=1; protected=131; exemptions=8; rls_enabled=131; rls_forced=131; policies=544; direct_adapters=130; function_only=1; behavior=1052; tenant_fks=123; indexes=154; prisma_diff_indexes=137; test_files=118; tests=2165; prod_vulnerabilities=0; signed_packages=624; attestations=209 -->

This is the authoritative current checkpoint. Its machine-readable source is
`current-release-evidence.json`. The preserved raw execution artifacts are bound to a
tested-tree SHA-256, but the current tree differs and therefore requires regeneration.
Repository self-hashes provide tamper-evident consistency only; they are not independent
attestation. CI/OIDC/Sigstore provenance remains an external release gate. No deployment
or remote push was performed in this work scope; this is not inferred from Git refs.
`npm run verify:release-integrity` validates internal evidence consistency and may pass
while blocked. `npm run verify:release-ready` is the release gate and exits nonzero unless
the evidence status is `CURRENT_VERIFIED` and repository readiness is `READY`.

## Separate verdicts

| Decision | Current verdict | Basis |
|---|---|---|
| Local engineering candidate | NO-GO — EVIDENCE REGENERATION REQUIRED | Raw artifacts describe the preserved tested tree, not the current integrated tree |
| Supervised synthetic-data pilot | NO-GO — EVIDENCE REGENERATION REQUIRED | Regenerate all raw artifacts on the final integrated tested tree before reconsidering this gate |
| Production PHI or unattended autonomous receptionist | NO-GO | Deployed topology, provider, legal, clinical, privacy, security-operations, backup/restore, and organizational compliance evidence remain external activation prerequisites |

No repository document is a HIPAA, SOC 2, GDPR, or WCAG certification or legal opinion.

## Current engineering evidence

- All 88 migrations apply in a disposable database.
- The catalog has 139 application tables plus one Prisma metadata table: 131 protected
  tables and eight explicit application-table exemptions. All 131 protected tables have
  ENABLE and FORCE RLS; 544 policies are installed; `app_rls` is non-superuser,
  non-BYPASSRLS, owns no protected table, and has the expected least privileges.
- Behavioral RLS passes 1,052 assertions: 130 direct protected-table adapters plus one
  function-only protected table, including same-tenant, cross-tenant, no-context, public
  ingress, relationship, callback-tenant, and pool-reuse behavior.
- Drift/lifecycle evidence recognizes 123 composite tenant foreign keys, 154 managed
  indexes in the repository manifest, and 137 Prisma-diff-visible managed indexes.
- The preserved full regression artifact passes 118 files and 2,165 tests; it must be regenerated for the current tree.
- Production dependency audit reports zero vulnerabilities; signature evidence reproduced
  624 signed packages and 209 attestations.

## Current gates

| Gate | Status |
|---|---|
| Artifact, validation, typecheck, lint, production build | PASS |
| RLS catalog/runtime posture | PASS: 131/131 ENABLE+FORCE; 544 policies |
| Restricted-role behavior | PASS: 1,052/1,052 assertions |
| Drift and lifecycle | PASS: 88 migrations; 123 tenant FKs; 154 managed/137 diff-visible indexes |
| Full repository regression | REGENERATION REQUIRED: preserved artifact is 118 files; 2,165 tests |
| Production dependency audit/signatures | PASS: zero vulnerabilities; 624 packages; 209 attestations |
| Immutable current tag | NOT MET: candidate is intentionally reported as untagged |
| Production/PHI activation | NO-GO: external gates remain |

No production deployment, remote push, production database access, real PHI, call, message,
appointment, eligibility check, claim, or payment was performed.
