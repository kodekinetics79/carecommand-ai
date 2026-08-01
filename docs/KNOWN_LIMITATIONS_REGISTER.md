# Known Limitations Register

Last updated: 2026-07-31

<!-- CURRENT_RELEASE_EVIDENCE date=2026-07-31; evidence_status=REGENERATION_REQUIRED; binding=tested_tree_sha256_in_machine_manifest; migrations=88; application_tables=139; metadata_tables=1; protected=131; exemptions=8; rls_enabled=131; rls_forced=131; policies=544; direct_adapters=130; function_only=1; behavior=1052; tenant_fks=123; indexes=154; prisma_diff_indexes=137; test_files=118; tests=2165; prod_vulnerabilities=0; signed_packages=624; attestations=209 -->

This register keeps pilot language honest. It should be reviewed before every
customer demo, validation cycle, and go/no-go decision.

| Limitation | Current status | Customer-safe framing | Required closure |
| --- | --- | --- | --- |
| Browser golden journey evidence | Local real-backend browser checkpoint exists; no final deployed-URL capture | Local browser evidence is not deployed acceptance | Capture traces/video against the approved staging deployment |
| Live third-party integrations | Mostly sandbox/mock locally | Provider modes are explicit; live evidence requires client-approved credentials | Run live/sandbox provider validation with signed scope |
| Deployed DB-level RLS topology | Local catalog and all-table behavior pass: 131 protected tables, 1,052 assertions | Complete local proof is not proof of deployed credentials, grants, or pooling | Re-run catalog/role/behavior probes against approved managed topology |
| HIPAA production readiness | Not proven by code alone | Technical controls exist, but contractual/operational evidence is required | BAAs, policies, access reviews, incident process, audit evidence |
| Backup restore drill | Runbook added; actual production-like drill not yet executed | Recovery plan is documented; restore evidence required before go-live | Execute isolated restore and record evidence |
| Legacy platform token | Disabled in production by default; break-glass flag exists | Production operations should use PlatformUser login/JWT, not static tokens | Keep `PLATFORM_LEGACY_TOKEN_ENABLED=false` unless formally approved |
| Performance capacity | Concurrent simulation passed locally; no full load profile | Tested capacity is limited to local simulation | Run burst/endurance/degraded-provider performance tests |
| Caregiver/minor/dependent flows | Must be confirmed against implementation scope | Supported only where explicitly enabled in client workflow | Add browser/API tests or scope out |
| Large frontend bundle | Build passes with chunk-size warning | Not a functional blocker; performance tuning recommended | Split routes/chunks after pilot-critical gates |
| Repository history secret scan | CI gitleaks policy exists; this evidence run does not claim an independently archived full-history report | Current-tree checks do not replace history proof | Attach blocking CI/history-scan artifact for the exact release candidate |
