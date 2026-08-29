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
