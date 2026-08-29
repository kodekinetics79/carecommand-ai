# Revenue Module Hardening Cycle

Audit date: 2026-08-29. Scope: the six surfaces in the Revenue nav group —
`/revenue`, `/revenue-protection`, `/insurance`, `/insurance-eligibility`,
`/doctor-workspace`, `/benchmarking`.

Method: 6 SDET surface audits + 3 consultant panels (RCM market standard,
product design/IA, data-spine architecture), adversarially verified.
80 findings, 14 pilot-blocking.

## Verdict

Not pilot-ready. The blocker is not polish — it is that most numbers on these
screens have no producer. Three tables the module renders (`RevenueSnapshot`,
`ProviderProfile`'s eight metric columns, `Competitor`/`CompetitorReviewInsight`/
`ReputationCase`) have **zero writers anywhere in the repo, including the
seeder**. Evidence: 5,957 tenants in the dev database, 0 `RevenueSnapshot` rows
ever written; 1,701 `ProviderProfile` rows, 0 with a non-zero `utilization` or
`revenueThisMonth`.

The payments/deposits half (`loadOverview`, revenue-protection.ts:1547-1697) is
genuinely derived from transactions and is above market standard — it
de-duplicates webhook-settled deposits so money is counted once. That half stays.

## CTO decisions

**D1 — Derive, do not roll up.** `RevenueSnapshot` is retired as a read source.
The trend is computed live with `date_trunc('month')` over `PaymentTransaction`.
No job, no Redis, no staleness, and it works on the Vercel deploy which has no
worker. Rejected the rollup-job option: its unique index is `NULLS DISTINCT`, so
a tenant-level upsert would duplicate on every run.

**D2 — Provider metrics are per-period facts, not entity attributes.** Computed
on read from `Appointment`, `Review`, and `ProviderAvailability`. The eight
stored columns stop being read.

**D3 — One money definition.** The aggregate block in `loadOverview` is extracted
to a shared function and is the only place net collections are defined.

**D4 — Adopt the repo's own screen-state contract.** The Revenue module is the
last hold-out on the legacy `useApiResource`. Migrate to `useResource` +
`ResourceSection`, where `empty` is only reachable from a response that said
zero. This deletes the "loading rendered as Unavailable" class outright.

**D5 — Scope to pre-visit revenue integrity.** No claims, ERA/835, denial
management or AR aging tonight. The RCM panel's advice stands: do not try to
become Waystar. Make what exists true.

**D6 — One page, one name.** `/benchmarking` redirects to `/clinic-radar` and
leaves the Revenue nav. A competitor board with no ingestion path is not a
Revenue feature.

**D7 — Fabricated money is the top priority.** A hardcoded $50 deposit fallback
and null-benefits-rendered-as-$0 charge and misreport real patient money. These
outrank every cosmetic finding.

## What was delivered (branch feat/revenue-module-hardening-20260829)

Six commits on top of f4ebfbc. Built in an isolated git worktree because another
session was concurrently editing the same working tree, including
server/modules/revenue-protection.ts.

| # | Commit | What changed |
|---|--------|--------------|
| 1 | `feat(revenue): derive revenue and provider metrics…` | `server/modules/revenue/{service,routes}.ts`; one shared net-collections definition; `/v1/providers/overview` stops serving the eight dead columns; `/benchmarking` redirects |
| 2 | `feat(revenue): stop rendering "not measured" as a number` | Revenue and Provider Productivity on `useResource`/`ResourceSection`; waterfall, branch-mix chart and the "Illustrative example" card deleted |
| 3 | `fix(revenue): never invent a patient's money…` | $50 deposit floor, the `Math.max(185, …)` formula on all three sites, `?? 0` money tiles, and the hardcoded "Mock Mode" all removed; unreported benefits stay null |
| 4 | `feat(revenue): capture the charge when the appointment is booked` | `defaultAppointmentValue` reaches `Appointment.value` on all four booking paths |
| 5 | `test(revenue): prove a clinic's work reaches its revenue figures` | End-to-end journey: book → complete → pay → refund → no-show, plus tenant isolation |
| 6 | `fix(revenue): make the eligibility queue today's work again` | Clinic-timezone day window + actionable statuses; the queue refetches after every action |
| 7 | `fix(revenue): close the regressions the verification audit found` | `revenue:read` gate on per-clinician money; Dashboard migrated off the removed columns; a fourth fabricated figure (`?? 180`) removed; lint restored |
| 8 | `feat(revenue): give the clinic a way to price its work…` | Service Pricing page; leave removed from the utilisation denominator; currency reported and honoured instead of hardcoded USD |
| 9 | `fix(revenue): a simulated payer response is not coverage…` | SIMULATED results no longer write coverage state, open the self-book gate or count in the KPI; sandbox refused in production; the Command Center headline reads real money and gates it on `revenue:read` |
| 10 | `fix(revenue): repair the three broken write paths…` | Create Rule accepts the tenant-wide scope; branch-scoped staff can see the network rules charging their patients; `/payment-link` is idempotent |
| 11 | `fix(insurance): a refused toggle must say so…` | Payer-acceptance failures are reported; duplicate KPI tile replaced; failed load no longer claims an empty clinic |
| 12 | `fix(revenue): one open alert per subject, not one per check` | Eligibility alerts dedupe; BILLING's access to `/revenue` held true by test |

### The verification round
An independent four-lens SDET audit plus a consultant re-judgement ran against
the branch and found 26 findings, several of them real regressions this work had
introduced: per-clinician revenue readable with `staff:read`, the Dashboard left
reading columns removed from the wire, a surviving `?? 180` visit price feeding a
live payment link, and a failing `npm run lint`. Commits 7 and 8 close them.
The consultant's judgement of the first six commits — *"the module has moved from
'the screens show figures no code can produce' to 'the figures are real, and the
last mile hasn't caught up'"* — is the fair summary, and the last mile is what
commit 8 is.

### Verified against a live API, not only by reading code
An isolated harness tenant (`scripts/revenueHarness.ts`) seeded with known-true
money returns exactly the expected figures: net collections 430
(220 + 220 − 50 refund + 40 unlinked manual deposit), open AR 130, booked value
660, lost value 220, utilisation 0.0238 (240 booked minutes over 10,080
available), provider revenue 440 USD, month boundaries at `2026-08-01T04:00:00Z`
— midnight Aug 1 in `America/New_York`.

### Test position
147/147 frontend. Full server suite 1164 passing. The three failures
(`pilotImport` ×2, `eligibilityReconciliationQueue`) reproduce identically at
f4ebfbc in a separate worktree, so they are pre-existing and unrelated.

## What remains

Wave B of the audit backlog is not done and should not be assumed:
one branch semantic for nullable-branch rows, cents precision, alert lifecycle
CLOSURE (de-duplication is done; a resolve path is not), PHI minimisation on
`/overview`, cursor pagination on the work queues, and the
`/insurance-eligibility` surface's own screen-state migration plus its
patient picker, which is still capped at the first 100 patients by UUID. `/clinic-radar` is still backed by tables with no
ingestion path.

One known gap the audit named that is deliberately still open:

- **`recommendedCollectAmount` is assembled from undocumented coefficients**
  (deductible x 0.25, visit x 0.5, balance x 0.25, visit x 0.4). It is now gated
  on a recorded visit price, so it is no longer fabricated from a constant — but
  a billing manager will still ask where those factors come from, and there is
  no payer-derived answer. It needs a fee schedule, not a formula.

Post-visit RCM — claims, ERA/835, denial management, AR aging — remains
deliberately out of scope per D5.
