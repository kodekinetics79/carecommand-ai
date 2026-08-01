# M16 Command Analytics — Remediation Delivery Evidence

Candidate scope: M16-F01 through M16-F04 only. This document is author evidence, not independent acceptance and not a production/compliance certification.

## Corrected contracts

- `/v1/dashboard/summary` requires `operations:read`, declares tenant versus authenticated-branch scope, computes “today” per active clinic timezone, redacts financial fields without a financial grant, and represents an absent revenue snapshot as `null` rather than zero.
- Dashboard opportunity value is the sum of stored `Opportunity.expectedRevenue` in the authenticated scope. It no longer combines unrelated lead and conversation estimates or calls the result “active” without a lifecycle contract.
- Dashboard call values are labeled as AI-handled and unread call records. The UI no longer calls `aiHandled` records “recovered calls.” Provider/branch health, staff load, severity, and confidence are not inferred when source fields are absent.
- ClinicRadar renders stored competitor and reputation records with their stored timestamps and disclosed display rules. It makes no generated revenue, confidence, health, compliance, “real-time,” or provenance-verification claim. The `/benchmarking` alias does not implement statistically governed benchmarking.
- Opportunity Center uses only stored record values. Category-derived cost, patient-impact, compliance-risk, automation-eligibility, and fake approval/assignment/send transitions were removed.
- Opportunity snooze/dismiss is branch-bound, reason-required, optimistic-concurrency protected, and writes the disposition plus audit event in one tenant-context transaction. It cannot approve a campaign, alter recorded revenue, or claim execution.
- Each multi-source page names partial source failure and preserves successful data rather than displaying an error as an empty/zero result.

## Executed evidence

All values below were produced in the isolated M16 worktree with synthetic records and no provider calls.

| Evidence | Result |
|---|---|
| Prisma migrations on fresh disposable PostgreSQL | 105/105 applied |
| `endpointAuthorization.integration.test.ts` on fresh disposable DB | 29/29 passed |
| Dashboard service/UI + ClinicRadar + Opportunity Center focused tests | 9/9 passed |
| API TypeScript check + application TypeScript check | passed |
| Full ESLint | passed |
| Production TypeScript/Vite build | passed |
| `git diff --check` | passed |

Focused command manifest:

```text
npx vitest run server/test/dashboardClinicalTruth.unit.test.ts server/test/dashboardClinicalTruth.ui.test.tsx server/test/clinicRadarTruthfulness.unit.test.tsx server/test/opportunityCenterGovernance.unit.test.tsx
npx tsx server/scripts/withDisposableRlsDatabase.ts -- npx vitest run server/test/endpointAuthorization.integration.test.ts
npm run api:typecheck
npx tsc -p tsconfig.app.json --noEmit
npm run lint
npm run build
git diff --check
```

## Deliberate non-claims and remaining gates

- No browser automation result is claimed. The in-app browser capability was unavailable under the current sandbox policy; React/JSDOM and server-injection tests are the available UI/API evidence.
- No live competitor source, statistically governed cross-clinic benchmark, analytics warehouse, payment, telephony, AI-provider, or production observability evidence is claimed.
- M16-F05 through M16-F09 remain `IN DISCOVERY` except for the narrow dashboard snapshot null-handling improvement recorded in the inventory.
- Independent analytics-truthfulness review is required before any touched feature is marked `COMPLETE` or integrated as an accepted candidate.
