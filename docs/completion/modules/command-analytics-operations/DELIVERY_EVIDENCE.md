# M16 Command Analytics — Remediation Delivery Evidence

Candidate scope: M16-F01 through M16-F06, M16-F08, and M16-F09. M16-F07 remains explicitly incomplete. This document is author evidence, not independent acceptance and not a production/compliance certification.

## Corrected contracts

- `/v1/dashboard/summary` requires `operations:read`, declares tenant versus authenticated-branch scope, computes “today” per active clinic timezone, redacts revenue snapshots, the `Opportunity.expectedRevenue` aggregate, approval-flag count, and related capability flags without `revenue:read` or `billing:read`, and represents an absent revenue snapshot as `null` rather than zero.
- Dashboard opportunity value is the sum of stored `Opportunity.expectedRevenue` for active records in the authenticated scope. The approval indicator counts only active `Opportunity` rows whose stored `ownerApprovalRequired` flag is true; its UI says exactly that rather than implying approval workflow evidence.
- `RevenueSnapshot`, `Opportunity`, `RevenueLeak`, campaign, and appointment-value analytics do not persist currency. M16 now renders those numbers—including compact chart ticks—as `currency unspecified` and does not apply the former client preference, which relabeled values without conversion.
- Dashboard call values are labeled as AI-handled and unread call records. The UI no longer calls `aiHandled` records “recovered calls.” Provider/branch health, staff load, severity, and confidence are not inferred when source fields are absent.
- ClinicRadar renders stored competitor and reputation records with their stored timestamps and disclosed display rules. Selected-clinic counts, groups, rankings, competitor cards, and timeline all use the selected clinic and refetch branch-scoped API data. Missing/legacy-zero competitor ratings are stored as `NULL`, display as unavailable with absent provenance, and do not contribute rating-based priority. A failed competitor request renders the source unavailable and cannot fall through to a stored-empty claim. It makes no generated revenue, confidence, health, compliance, “real-time,” or provenance-verification claim. The `/benchmarking` alias does not implement statistically governed benchmarking.
- Opportunity Center uses only stored record values. Category-derived cost, patient-impact, compliance-risk, automation-eligibility, and fake approval/assignment/send transitions were removed. The UI exposes `ownerApprovalRequired` only as the exact stored `true`/`false` flag and explicitly does not infer workflow state.
- Opportunity defer/dismiss is branch-bound, active-queue-only, reason-required, optimistic-concurrency protected, and writes the disposition plus audit event in one tenant-context transaction. Deferred/dismissed/terminal rows are excluded from the default active list, explicit disposition filters are available, and terminal records cannot be dispositioned again. “Defer” makes no timed-resume promise because no resume field exists. It cannot approve a campaign, alter recorded revenue, or claim execution.
- Operational-signal triage is tenant-wide-permission gated, reason-required, optimistic-concurrency protected, terminal-state aware, and atomically audited.
- AI recommendation review is pending-only and can record acceptance, rejection, or dismissal. It cannot write `executed`; every successful response and audit record explicitly says `executionPerformed: false`.
- The briefing identifies itself as deterministic rules, not AI execution. Its rolling appointment interval is named `appointments24To48HoursMissingIntake`; completed and no-show appointment counts no longer imply that outreach or review requests are authorized.
- `BusinessEvent` remains best-effort internal telemetry. It is not treated as an authoritative audit/compliance record, and M16-F07 remains incomplete pending catalog-wide schemas, delivery/replay guarantees, and consumer contracts.
- Advisory opportunity facts exclude deferred, dismissed, snoozed and terminal opportunity states, so inactive records cannot become a top opportunity, opportunity value, or recommended action.
- Each multi-source page names partial source failure and preserves successful data rather than displaying an error as an empty/zero result. Dashboard branch, provider, campaign, revenue, and priority-action surfaces retain separate availability state and render `unavailable` when their own source fails.
- ClinicRadar begins every retry and clinic-scope change with fresh loading/error state; a successful response removes stale unavailable and partial-source claims.
- The operations verifier refuses direct execution, production mode, missing/malformed generated disposable names, URL/database mismatches, or wrong runtime roles. The wrapper overwrites any inherited `PLATFORM_DATABASE_URL` with a URL for the generated disposable database that assumes `app_platform`; neither the verifier nor the disposable test setup changes the cluster-global role password.

## Executed evidence

All values below were produced in the isolated M16 worktree with synthetic records and no provider calls.

| Evidence | Result |
|---|---|
| Prisma migrations on fresh disposable PostgreSQL | 106/106 applied |
| Dirty legacy competitor-rating upgrade (`0`, `0.5`, `4.25`, `6`) | passed; invalid values became `NULL`, `4.25` survived, nullable/default/check contract verified |
| Prisma drift guard on fresh disposable PostgreSQL | passed; only 122 migration-owned composite FKs and 136 migration-owned indexes differ |
| Advisory governance + endpoint authorization on fresh disposable DB | 34/34 passed |
| Dashboard service/UI + ClinicRadar + Opportunity Center focused tests | 18/18 passed |
| Disposable lifecycle + environment-schema guards | 45/45 passed, including inherited platform URL escape regression |
| Forced-RLS behavioral coverage on fresh disposable DB | 1052/1052 passed |
| Core operations verification on fresh disposable DB | 18/18 checks passed, including forced-RLS fixture visibility |
| API TypeScript check + application TypeScript check | passed |
| Full ESLint | passed |
| Production TypeScript/Vite build | passed |
| `git diff --check` | passed |

Focused command manifest:

```text
npx vitest run server/test/dashboardClinicalTruth.unit.test.ts server/test/dashboardClinicalTruth.ui.test.tsx server/test/dashboardPartialSources.ui.test.tsx server/test/clinicRadarTruthfulness.unit.test.tsx server/test/opportunityCenterGovernance.unit.test.tsx
npx vitest run server/test/rlsDatabaseLifecycle.unit.test.ts server/test/envSchema.test.ts
npm run verify:competitor-rating-migration-upgrade
npx tsx server/scripts/withDisposableRlsDatabase.ts -- npx vitest run server/test/advisoryGovernance.test.ts server/test/endpointAuthorization.integration.test.ts
npm run test:rls:behavior
RLS_DISPOSABLE_DB_ACK=CREATE_AND_DROP_LOCAL_RLS_TEST_DATABASE DATABASE_MIGRATION_URL="$LOCAL_ADMIN_DATABASE_URL" npx tsx server/scripts/withDisposableRlsDatabase.ts -- npx tsx server/modules/operations/operations.verify.ts
npx tsx server/scripts/withDisposableRlsDatabase.ts -- npm run verify:prisma-drift
npm run api:typecheck
npx tsc -p tsconfig.app.json --noEmit
npm run lint
npm run build
git diff --check
```

## Deliberate non-claims and remaining gates

- No browser automation result is claimed. The in-app browser capability was unavailable under the current sandbox policy; React/JSDOM and server-injection tests are the available UI/API evidence.
- No live competitor source, statistically governed cross-clinic benchmark, analytics warehouse, payment, telephony, AI-provider, or production observability evidence is claimed.
- M16-F07 remains `IN DISCOVERY`. M16-F01-F06/F08-F09 have author evidence only; F08 snapshot lineage and all named external/browser evidence remain open.
- Independent analytics-truthfulness review is required before any touched feature is marked `COMPLETE` or integrated as an accepted candidate.
