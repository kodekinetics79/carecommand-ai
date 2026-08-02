# M16 Command Analytics — Remediation Delivery Evidence

Candidate scope: M16-F01 through M16-F06, M16-F08, and M16-F09. M16-F07 remains explicitly incomplete. This document is author evidence, not independent acceptance and not a production/compliance certification.

## Corrected contracts

- `/v1/dashboard/summary` requires `operations:read`, declares tenant versus authenticated-branch scope, computes “today” per active clinic timezone, redacts revenue snapshots, the `Opportunity.expectedRevenue` aggregate, approval-flag count, and related capability flags without `revenue:read` or `billing:read`, represents an absent revenue snapshot as `null` rather than zero, and returns the actual selected `revenueSnapshotPeriod`. The command deck displays that period and never relabels an old snapshot as “this month.”
- Dashboard opportunity value is the sum of stored `Opportunity.expectedRevenue` for active records in the authenticated scope. The approval indicator counts only active `Opportunity` rows whose stored `ownerApprovalRequired` flag is true; its UI says exactly that rather than implying approval workflow evidence.
- `RevenueSnapshot`, `Opportunity`, `RevenueLeak`, campaign, and appointment-value analytics do not persist currency. M16 now renders those numbers—including compact chart ticks—as `currency unspecified` and does not apply the former client preference, which relabeled values without conversion.
- Dashboard call values are labeled as AI-handled and unread call records. The UI no longer calls `aiHandled` records “recovered calls.” Provider/branch health, staff load, severity, and confidence are not inferred when source fields are absent. The command deck reports neutral risk/no-show and unread-record counts without manufacturing High/Elevated/Low queue severity.
- Campaign presentation uses the authoritative stored lifecycle status plus recorded result fields. Scheduled, completed, cancelled, failed, paused, and approval-required zero-result records receive review-language appropriate to their stored status; they are never told to approve or launch based on the absence of result counts.
- ClinicRadar renders stored competitor and reputation records with their stored timestamps and disclosed display rules. Selected-clinic counts, groups, rankings, competitor cards, and timeline all use the selected clinic and refetch branch-scoped API data. Missing/legacy-zero competitor ratings are stored as `NULL`, display as unavailable with absent provenance, and do not contribute rating-based priority. A failed competitor request renders the source unavailable and cannot fall through to a stored-empty claim. It makes no generated revenue, confidence, health, compliance, “real-time,” or provenance-verification claim. The `/benchmarking` alias does not implement statistically governed benchmarking.
- Opportunity Center uses only stored record values. Category-derived cost, patient-impact, compliance-risk, automation-eligibility, and fake approval/assignment/send transitions were removed. The UI exposes `ownerApprovalRequired` only as the exact stored `true`/`false` flag and explicitly does not infer workflow state.
- Opportunity defer/dismiss is branch-bound, active-queue-only, reason-required, optimistic-concurrency protected, and writes the disposition plus audit event in one tenant-context transaction. Deferred/dismissed/terminal rows are excluded from the default active list, explicit disposition filters are available, and terminal records cannot be dispositioned again. “Defer” makes no timed-resume promise because no resume field exists. It cannot approve a campaign, alter recorded revenue, or claim execution.
- Operational-signal triage is tenant-wide-permission gated, reason-required, optimistic-concurrency protected, terminal-state aware, and atomically audited.
- AI recommendation review is pending-only and can record acceptance, rejection, or dismissal. It cannot write `executed`; every successful response and audit record explicitly says `executionPerformed: false`.
- The briefing identifies itself as deterministic rules, not AI execution. Its rolling appointment interval is named `appointments24To48HoursMissingIntake`; completed and no-show appointment counts no longer imply that outreach or review requests are authorized.
- `BusinessEvent` remains best-effort internal telemetry. It is not treated as an authoritative audit/compliance record, and M16-F07 remains incomplete pending catalog-wide schemas, delivery/replay guarantees, and consumer contracts.
- The all-advisor brief requires the union of operational, revenue, CRM, staff, campaign, patient, and appointment read grants. A single `/ask` request requires only the selected advisor's source-domain grants and lazily loads only those domains. A synthetic operations-only custom role can ask the operations advisor while revenue advice and the all-advisor brief remain denied; an `AUDITOR` remains denied before service access.
- Advisory opportunity facts exclude deferred, dismissed, snoozed and terminal opportunity states, so inactive records cannot become a top opportunity, opportunity value, or recommended action. Advisory responses expose `answerSource` and methodology. Because contributing financial records have no shared stored currency and no validated outcome/confidence model, `expectedImpact` and `confidence` are explicitly unavailable rather than fabricated; stored amounts are labeled `currency unspecified` and stored confidence is qualified as source metadata with unrecorded methodology.
- Every advisory source query uses an explicit minimum projection or exact aggregate. Patient lifecycle aggregation uses a parameterized tenant-context grouped count that reads only `lifecycleStage`, avoiding Prisma's otherwise implicit patient identifier selection; patient names, identifiers, review text/AI drafts, unused branch joins, and unused source fields are not loaded. Exact aggregate queries replace capped samples for leak, patient, campaign-amount, missed-call, task, conversation, appointment, reputation, review-request, and review counts. Representative rows are loaded separately, including a true scope-wide slowest-response record. Runtime table-privilege revocation proves a single operations answer does not touch unrelated patient, revenue, campaign, staff-profile, or reputation tables.
- Open-task evidence excludes completed tasks, and overdue counts require both an open lifecycle and a due date before the reference time. Revenue and competitor narratives describe only stored record counts and disclosed provenance limitations; they do not claim recoverability, market pressure, causal openings, or likely outcomes.
- Campaign records have no branch attribution. Clinic-scoped advisory answers therefore do not query or present tenant-wide campaign names, audience sizes, or financial evidence and instead disclose the omission; tenant-scoped guidance labels a campaign active only when its stored lifecycle is actually active.
- Advisory Room brief and interactive answer state are keyed to clinic scope (and answers additionally to advisor). A clinic change synchronously quarantines the prior answer through pending and failed loads, while abort signals and monotonic request epochs prevent stale success/failure from replacing current state. An explicit answer is rendered even if the initial briefing remains pending, and a late brief cannot overwrite it.
- Each multi-source page names partial source failure and preserves successful data rather than displaying an error as an empty/zero result. Dashboard branch, provider, campaign, revenue, and priority-action surfaces retain separate availability state and render `unavailable` when their own source fails.
- ClinicRadar begins every retry and clinic-scope change with fresh loading/error state; a successful response removes stale unavailable and partial-source claims.
- The operations verifier refuses direct execution, production mode, missing/malformed generated disposable names, URL/database mismatches, or wrong runtime roles. Destructive lifecycle entry accepts only a URL endpoint in IPv4 `127/8`, IPv6 `::1`, or `localhost` followed by a database-confirmed loopback server address; RFC1918 and IPv6 ULA server addresses are explicitly rejected. The wrapper overwrites any inherited `PLATFORM_DATABASE_URL` with a URL for the generated disposable database that assumes `app_platform`; neither the verifier nor the disposable test setup changes the cluster-global role password.
- The RLS catalog now classifies the four PartnerReport migration/preflight provenance tables as deployment-only, access-revoked evidence and records `PartnerReport`, `User`, and `UserClinicAccess` as runtime-read-only function-owned workflows. No RLS policy or runtime privilege was weakened.

## Executed evidence

All values below were produced in the isolated M16 worktree with synthetic records and no provider calls.

| Evidence | Result |
|---|---|
| Prisma migrations on fresh disposable PostgreSQL | 106/106 applied |
| Dirty legacy competitor-rating upgrade (`0`, `0.5`, `4.25`, `6`) | passed; invalid values became `NULL`, `4.25` survived, nullable/default/check contract verified |
| Prisma drift guard on fresh disposable PostgreSQL | passed; only 122 migration-owned composite FKs and 136 migration-owned indexes differ |
| Advisory governance + endpoint authorization on fresh disposable DB | 39/39 passed, including visible provenance/methodology, exact AUDITOR denial, ANALYST authorization, advisor-specific custom-role authorization, null impact/confidence, and old-snapshot period |
| Dashboard service/UI + ClinicRadar + Opportunity Center + disposable lifecycle/environment focused tests | 73/73 passed, including old-snapshot rendering, neutral queue counts, campaign lifecycle, and RFC1918/ULA rejection |
| Expanded final analytics/advisory suite on fresh disposable DB | 123/123 passed across 10 files, including exact clinic-change pending/failure quarantine, explicit-answer precedence over a pending brief, branch campaign omission, advisor-specific source denial, query projection exhaustiveness, above-cap exact aggregates across every advisory counter, completed-undated task exclusion, true slowest-staff selection, stale advisor/brief success/failure, retry error clearing, dashboard truthfulness, ClinicRadar, Opportunity Center, lifecycle, and environment coverage |
| Advisory Room interaction suite after final lint correction | 7/7 passed, including the exact scope and loading regressions above |
| RLS catalog on fresh disposable PostgreSQL | passed; 143 application tables, 131 protected, 12 explicit exemptions, 544 policies, 131 enabled/FORCE |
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
npx vitest run server/test/advisoryRoomInteraction.unit.test.tsx
npx tsx server/scripts/withDisposableRlsDatabase.ts -- sh -c 'npm run rls:verify && npx vitest run server/test/rlsBehavioralCoverage.integration.test.ts'
RLS_DISPOSABLE_DB_ACK=CREATE_AND_DROP_LOCAL_RLS_TEST_DATABASE DATABASE_MIGRATION_URL="$LOCAL_ADMIN_DATABASE_URL" npx tsx server/scripts/withDisposableRlsDatabase.ts -- npx tsx server/modules/operations/operations.verify.ts
npx tsx server/scripts/withDisposableRlsDatabase.ts -- npm run verify:prisma-drift
npm run api:typecheck
npx tsc -p tsconfig.app.json --noEmit
npm run lint
npm run build
git diff --check
```

## Release-integration reproduction

The accepted M16 lineage through `ff493384489704e3aa4e3a5a41beb229f30f242a` was replayed onto authoritative base `3537407cdf81578f5d89264c5a9405c9ab871f98` in an isolated worktree. This is integration-author evidence, not a new independent acceptance decision.

| Integration gate | Result |
|---|---|
| Fresh PostgreSQL migration deployment | 114/114 migrations applied |
| Analytics UI/unit truthfulness | 81/81 passed |
| Advisory governance + endpoint authorization | 43/43 passed |
| M15 AI-governance compatibility | 21/21 passed after reconciling source-grant and CAS-triage expectations |
| Representative portal, revenue, compliance, and clinical regressions | 71/71 passed |
| Core operations verifier | 18/18 passed |
| Forced-RLS behavioral coverage | 1085/1085 passed |
| RLS catalog | 147 application tables; 135 protected and FORCE-enabled; 12 exemptions; 558 policies; passed |
| Competitor-rating dirty upgrade | passed for legacy `0`, `0.5`, `4.25`, and `6` fixtures |
| Prisma drift | passed; 122 migration-owned composite foreign keys and 135 migration-owned indexes |
| Prisma validation, API typecheck, ESLint, production build, and `git diff --check` | passed |

The guarded disposable-database wrapper was exercised through a localhost-only TCP proxy into a separately created and removed synthetic PostgreSQL container so PostgreSQL itself reported a loopback server address. The source loopback/RFC1918/ULA refusal control was not bypassed or weakened.

## Deliberate non-claims and remaining gates

- No browser automation result is claimed. The in-app browser capability was unavailable under the current sandbox policy; React/JSDOM and server-injection tests are the available UI/API evidence.
- No live competitor source, statistically governed cross-clinic benchmark, analytics warehouse, payment, telephony, AI-provider, or production observability evidence is claimed.
- M16-F07 remains `IN DISCOVERY`. M16-F01-F06/F08-F09 have author evidence only; F08 snapshot lineage and all named external/browser evidence remain open.
- Independent analytics-truthfulness review is required before any touched feature is marked `COMPLETE` or integrated as an accepted candidate.
