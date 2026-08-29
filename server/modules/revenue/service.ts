import { Prisma } from '../../generated/prisma/client';
import { db } from '../../lib/db';
import { runWithTenantContext } from '../../lib/tenantContext';
import { clinicLocalMinuteToUtc, validateIanaTimezone } from '../../lib/scheduling';

// ===========================================================================
// Revenue truth service.
//
// WHY THIS FILE EXISTS. `RevenueSnapshot` and the eight metric columns on
// `ProviderProfile` (utilization, appointmentsToday, appointmentsThisMonth,
// rating, reviewCount, revenueThisMonth, repeatVisitRate, followUpRate) have no
// writer anywhere in this repository. Nothing has ever inserted a
// RevenueSnapshot row, and every ProviderProfile row still carries the column
// defaults. The product nevertheless rendered those defaults: a clinician with
// no availability configured was shown "0% utilization" and "0 reviews" as if
// the system had measured them and found them wanting. It had not measured
// anything. Reading an unwritten column and printing it as a verdict about a
// named human being is the specific failure this module removes.
//
// So the read path is derived live, here, from the tables that DO have writers:
// Appointment, PaymentTransaction, PaymentRequest, DepositRequirement,
// ProviderAvailability and CampaignAttribution. Nothing in this file writes.
//
// THE RULE THAT OUTRANKS EVERY OTHER RULE HERE: a metric that cannot be
// computed from real data is `null`, never `0`. Zero is a measurement. Null is
// the absence of one. Each function returns an `unavailable` map saying, per
// metric, which one it is and why — so the UI can render "not measured"
// instead of inventing a number, and so a support engineer can answer "where
// did this figure come from?" without reading code.
//
// SHAPE. `revenueSummary` keeps the exact arithmetic it had when it lived
// inline in revenue-protection.ts's loadOverview; it was moved, not rewritten,
// so that net collections has exactly one definition in the codebase. The
// trend, service-mix and provider functions are new.
//
// MONEY. Every amount stays a Postgres `numeric` all the way to the edge of
// this module — aggregates are cast to `text` in SQL and converted with
// Number() only at the point of serialization, so cents survive. Amounts are
// NEVER summed across currency codes: the per-currency breakdown is returned
// with its ISO code attached. `Appointment.value` has no currency column at
// all, so appointment-derived money carries `currency: null` rather than a
// guessed "USD".
//
// TIME. Day and month boundaries are cut in the branch's IANA timezone
// (Branch.timezone, prisma/schema.prisma:284, default Europe/London), never at
// server-local midnight and never in the browser. A tenant-wide read has no
// single branch to ask, so it states the zone it used in its own payload.
// ===========================================================================

/** The scope every function in this module runs under. `branchId` is the caller's own branch restriction, if any. */
export type RevenueScope = {
  tenantId: string;
  branchId?: string;
};

/**
 * The `{ branchId }`-or-`{}` filter object revenue-protection.ts already builds
 * from (auth branch, query branch). Spread straight into a Prisma `where`.
 */
export type BranchFilter = { branchId?: string };

/**
 * Prisma Decimal / numeric-as-string / number → JS number, at the serialization
 * boundary only. Mirrors the coercion revenue-protection.ts uses so the moved
 * summary produces byte-identical figures.
 */
function toNumber(value: unknown): number {
  if (typeof value === 'number') return value;
  if (typeof value === 'string') {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : 0;
  }
  if (value && typeof value === 'object' && 'toNumber' in value && typeof (value as { toNumber: () => number }).toNumber === 'function') {
    return (value as { toNumber: () => number }).toNumber();
  }
  return 0;
}

// --- Time, in the clinic's zone --------------------------------------------

/** Branch.timezone's schema default (prisma/schema.prisma:284). Used only when a tenant has no readable branch. */
export const DEFAULT_REPORTING_TIMEZONE = 'Europe/London';

type LocalDate = { year: number; month: number; day: number };

function localDateIn(instant: Date, timezone: string): LocalDate {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(instant);
  const read = (type: Intl.DateTimeFormatPartTypes) => Number(parts.find(p => p.type === type)?.value);
  return { year: read('year'), month: read('month'), day: read('day') };
}

function dateISO(date: LocalDate): string {
  return `${String(date.year).padStart(4, '0')}-${String(date.month).padStart(2, '0')}-${String(date.day).padStart(2, '0')}`;
}

/** Calendar arithmetic on a wall-clock date. UTC is used purely as an offset-free calendar here — no instant is implied. */
function addDays(date: LocalDate, days: number): LocalDate {
  const shifted = new Date(Date.UTC(date.year, date.month - 1, date.day + days));
  return { year: shifted.getUTCFullYear(), month: shifted.getUTCMonth() + 1, day: shifted.getUTCDate() };
}

function addMonths(date: LocalDate, months: number): LocalDate {
  const shifted = new Date(Date.UTC(date.year, date.month - 1 + months, 1));
  return { year: shifted.getUTCFullYear(), month: shifted.getUTCMonth() + 1, day: 1 };
}

function dayOfWeek(date: LocalDate): number {
  return new Date(Date.UTC(date.year, date.month - 1, date.day)).getUTCDay();
}

/**
 * The UTC instant at which a wall-clock day begins in `timezone`.
 *
 * Local midnight is not guaranteed to exist: a spring-forward that lands on
 * 00:00 deletes the whole first hour of the local day (São Paulo did this for
 * years), and clinicLocalMinuteToUtc correctly returns null inside that gap.
 * The true start of such a day is the first wall-clock minute the zone
 * actually has, so we walk forward to it. A gap is never longer than a couple
 * of hours; the bound is generous and the loop exits on the first minute in
 * every ordinary case.
 */
function zonedDayStartUtc(date: LocalDate, timezone: string): Date {
  const iso = dateISO(date);
  for (let minute = 0; minute < 360; minute += 1) {
    const instant = clinicLocalMinuteToUtc(iso, minute, timezone);
    if (instant) return instant;
  }
  // Unreachable for any real IANA zone; failing loudly beats reporting a window nobody can explain.
  throw new Error(`Timezone ${timezone} has no representable start for ${iso}`);
}

/**
 * A usable IANA zone, or the default.
 *
 * A branch row carrying an unparseable zone must not take a whole report down;
 * the read falls back to the column default and keeps serving numbers.
 */
function safeTimezone(candidate: string | null | undefined): string {
  try {
    return validateIanaTimezone(candidate ?? DEFAULT_REPORTING_TIMEZONE);
  } catch {
    return DEFAULT_REPORTING_TIMEZONE;
  }
}

export type ReportingZone = {
  timezone: string;
  /** 'branch' when exactly one branch was in scope; 'tenant' when the read spans the tenant. */
  scope: 'branch' | 'tenant';
  /** False when the tenant's branches do not all share one zone — the figures are then cut in `timezone` and the caller should say so. */
  uniform: boolean;
};

/**
 * Which zone this read's day/month boundaries are cut in.
 *
 * A branch-scoped read simply uses that branch's zone. A tenant-wide read has
 * no single answer, so it uses the tenant's oldest active branch and reports
 * `uniform: false` when the tenant's branches disagree. That is stated in the
 * response rather than hidden, because "revenue in March" means different money
 * in Auckland than in Los Angeles and the reader is entitled to know which one
 * they are looking at.
 */
/**
 * The [start, end) window covering today plus `horizonDays` further days, cut in
 * the clinic's own zone.
 *
 * Operational work queues are about the clinic's day, not the server's. A
 * front desk in Los Angeles opening the eligibility queue at 22:00 local is
 * still working on today's schedule, even though the server has already rolled
 * over to tomorrow in UTC.
 */
export function zonedDayWindow(now: Date, timezone: string, horizonDays: number): { start: Date; end: Date } {
  const today = localDateIn(now, timezone);
  const start = zonedDayStartUtc(today, timezone);
  const endDate = new Date(Date.UTC(today.year, today.month - 1, today.day + horizonDays + 1));
  const end = zonedDayStartUtc(
    { year: endDate.getUTCFullYear(), month: endDate.getUTCMonth() + 1, day: endDate.getUTCDate() },
    timezone,
  );
  return { start, end };
}

export async function resolveReportingZone(tenantId: string, branchId?: string): Promise<ReportingZone> {
  const branches = await db.branch.findMany({
    where: { tenantId, ...(branchId ? { id: branchId } : { active: true }) },
    select: { timezone: true },
    orderBy: { createdAt: 'asc' },
    take: 200,
  });
  const zones = branches.map(branch => branch.timezone).filter(Boolean);
  const timezone = safeTimezone(zones[0]);
  return {
    timezone,
    scope: branchId ? 'branch' : 'tenant',
    uniform: new Set(zones).size <= 1,
  };
}

/**
 * A JS instant expressed as a `timestamp without time zone` in UTC — which is
 * exactly how every Prisma DateTime column in this schema is stored
 * (TIMESTAMP(3), no zone, UTC contents). Going through timestamptz makes the
 * conversion explicit rather than relying on the session TimeZone setting.
 */
function utcTimestamp(instant: Date): Prisma.Sql {
  return Prisma.sql`${instant.toISOString()}::timestamptz AT TIME ZONE 'UTC'`;
}

// --- 1. Money summary (moved verbatim from revenue-protection.loadOverview) --

export type RevenueSummary = {
  paymentsDueToday: number;
  copaysExpected: number;
  depositsCollected: number;
  unpaidBalances: number;
  failedPayments: number;
  revenueProtected: number;
  /**
   * The currency these totals are in, or null when the tenant records more than
   * one and a single scalar cannot honestly carry them.
   *
   * The totals here are deliberately scalars — the revenue-protection overview
   * has always returned them that way and its callers depend on it — so the
   * currency has to travel beside them. Without it the UI had nothing to format
   * with and stamped 'USD' on every figure, which prints a UK clinic's pounds
   * as dollars. Branch.timezone defaults to Europe/London, so that is not a
   * hypothetical tenant.
   */
  currency: string | null;
  /** True when more than one currency code was recorded; read `currency` as unknown. */
  mixedCurrency: boolean;
  revenueAtRisk: number;
  /** The IANA zone the "due today" window was cut in. */
  timezone: string;
};

/**
 * Headline financial totals MUST be computed with DB aggregates, not by summing
 * a truncated page of rows — otherwise the dashboard silently under-reports
 * past the page size. All numbers are tenant-scoped (and, for RLS tables, read
 * under tenant context).
 *
 * This is the ONLY definition of net collections in the codebase. It used to be
 * inline in revenue-protection.ts's loadOverview; the arithmetic below is that
 * code, moved unchanged, comments and all. The one thing that did change is the
 * "today" window: it is now cut at the branch's local midnight instead of the
 * API server's, because a server in UTC was closing a London clinic's day an
 * hour early every summer.
 */
export async function revenueSummary(context: RevenueScope, branchFilter: BranchFilter): Promise<RevenueSummary> {
  const filter = branchFilter.branchId ? { branchId: branchFilter.branchId } : {};
  const zone = await resolveReportingZone(context.tenantId, branchFilter.branchId);
  const today = localDateIn(new Date(), zone.timezone);
  const dueStart = zonedDayStartUtc(today, zone.timezone);
  const dueEnd = zonedDayStartUtc(addDays(today, 1), zone.timezone);
  // Statuses that are NOT genuinely-open AR. `expired`/`failed`/`cancelled` requests
  // are dead (and expiry spawns a fresh row, so the same balance would otherwise be
  // counted twice); `collected`/`refunded` are settled. Only truly-open requests are
  // owed money. This prevents the stale-AR over-count.
  const NON_OPEN_REQUEST_STATUSES = ['collected', 'failed', 'expired', 'cancelled', 'refunded'];
  const [
    paymentsDueTodayCount,
    unpaidBalancesAgg,
    depositsCollectedAgg,
    failedPaymentsCount,
    succeededTransactionsAgg,
    refundedTransactionsAgg,
    revenueAtRiskAgg,
    collectedDeposits,
    succeededTxnRequestRows,
    currencyRows,
  ] = await Promise.all([
    db.paymentRequest.count({ where: { tenantId: context.tenantId, ...filter, status: 'pending', dueAt: { gte: dueStart, lt: dueEnd } } }),
    db.paymentRequest.aggregate({ _sum: { amount: true }, where: { tenantId: context.tenantId, ...filter, status: { notIn: NON_OPEN_REQUEST_STATUSES } } }),
    runWithTenantContext(context.tenantId, tx => tx.depositRequirement.aggregate({ _sum: { collectedAmount: true }, where: { tenantId: context.tenantId, ...filter, status: 'collected' } })),
    db.paymentTransaction.count({ where: { tenantId: context.tenantId, ...filter, status: 'failed' } }),
    db.paymentTransaction.aggregate({ _sum: { amount: true }, where: { tenantId: context.tenantId, ...filter, status: { in: ['succeeded', 'paid'] } } }),
    db.paymentTransaction.aggregate({ _sum: { amount: true }, where: { tenantId: context.tenantId, ...filter, status: 'refunded' } }),
    runWithTenantContext(context.tenantId, tx => tx.revenueProtectionAlert.aggregate({ _sum: { estimatedValue: true }, where: { tenantId: context.tenantId, ...filter, status: { not: 'resolved' } } })),
    // Collected deposits (to add manually-collected ones that have no transaction).
    runWithTenantContext(context.tenantId, tx => tx.depositRequirement.findMany({ where: { tenantId: context.tenantId, ...filter, status: 'collected' }, select: { paymentRequestId: true, collectedAmount: true } })),
    // Payment requests that already have a succeeded/paid transaction — a collected
    // deposit linked to one of these is ALREADY counted in the transaction total.
    db.paymentTransaction.findMany({ where: { tenantId: context.tenantId, ...filter, status: { in: ['succeeded', 'paid'] }, paymentRequestId: { not: null } }, select: { paymentRequestId: true } }),
    // Which currencies these scalars actually mix together, if any.
    db.paymentTransaction.findMany({
      where: { tenantId: context.tenantId, ...filter },
      select: { currency: true },
      distinct: ['currency'],
      take: 5,
    }),
  ]);

  const unpaidBalancesTotal = toNumber(unpaidBalancesAgg._sum.amount);
  const depositsCollectedTotal = toNumber(depositsCollectedAgg._sum.collectedAmount);
  // revenueProtected must count each economic event ONCE. A webhook-settled deposit is
  // written as BOTH a succeeded paymentTransaction AND a collected DepositRequirement,
  // so naively adding both aggregates double-counts it. The money-movement truth is the
  // net of transactions (succeeded/paid minus refunded); to that we add only the
  // manually-collected deposits that have NO linked transaction. Refunds reduce the
  // total via the refunded transactions (and their deposit flips out of 'collected').
  const succeededTxnRequestIds = new Set(
    succeededTxnRequestRows.map(r => r.paymentRequestId).filter((x): x is string => Boolean(x)),
  );
  const manualDepositsTotal = collectedDeposits
    .filter(d => !d.paymentRequestId || !succeededTxnRequestIds.has(d.paymentRequestId))
    .reduce((sum, d) => sum + toNumber(d.collectedAmount), 0);
  const netTransactionsTotal = toNumber(succeededTransactionsAgg._sum.amount) - toNumber(refundedTransactionsAgg._sum.amount);
  return {
    paymentsDueToday: paymentsDueTodayCount,
    // copaysExpected and unpaidBalances share the same definition (genuinely-open requests).
    copaysExpected: unpaidBalancesTotal,
    depositsCollected: depositsCollectedTotal,
    unpaidBalances: unpaidBalancesTotal,
    failedPayments: failedPaymentsCount,
    revenueProtected: netTransactionsTotal + manualDepositsTotal,
    currency: currencyRows.length === 1 ? currencyRows[0].currency : null,
    mixedCurrency: currencyRows.length > 1,
    revenueAtRisk: toNumber(revenueAtRiskAgg._sum.estimatedValue),
    timezone: zone.timezone,
  };
}

// --- 2. Monthly trend -------------------------------------------------------

/**
 * One money figure and the ISO-4217 code it is denominated in. `currency` is
 * null only for appointment-derived measures: `Appointment.value` has no
 * currency column, and naming a currency the database does not record would be
 * a guess dressed as data.
 */
export type TrendAmount = { currency: string | null; amount: number };

export type MonthlyRevenueTrendPoint = {
  /** First day of the month, in `timezone`, as YYYY-MM-DD. */
  periodStart: string;
  /** e.g. "Mar 2026". */
  label: string;
  /** Money actually received: succeeded/paid transactions minus refunded ones. */
  collected: TrendAmount[];
  /** Value of outcomes a campaign was credited with — evidence of influence, not a second pot of money. */
  campaignAttributed: TrendAmount[];
  /** Booked value of appointments that happened (COMPLETED, ARRIVED). Not cash. */
  bookedValue: TrendAmount[];
  /** Booked value of appointments that did not (NO_SHOW, CANCELED). Not a loss that was ever banked. */
  lostValue: TrendAmount[];
};

export type MonthlyRevenueTrend = {
  timezone: string;
  timezoneScope: ReportingZone['scope'];
  timezoneUniform: boolean;
  branchId: string | null;
  months: number;
  /** Newest LAST, so the array is already in chart order. */
  points: MonthlyRevenueTrendPoint[];
  /** Said in the payload because the previous waterfall chart added these four together and the sum meant nothing. */
  note: string;
};

const TREND_NOTE =
  'collected, campaignAttributed, bookedValue and lostValue are four different measures of four different things. '
  + 'They must never be added together or stacked into a single total: collected is cash received, campaignAttributed is '
  + 'credit for an outcome that is usually ALSO inside collected, and bookedValue/lostValue are appointment list value that '
  + 'was never money.';

type MonthWindow = { index: number; periodStart: string; label: string; startsAt: Date; endsAt: Date };

function monthWindows(now: Date, timezone: string, months: number): MonthWindow[] {
  const currentMonthStart = { ...localDateIn(now, timezone), day: 1 };
  const windows: MonthWindow[] = [];
  // Oldest first: index 0 is the leftmost bar, the last element is the current month.
  for (let back = months - 1; back >= 0; back -= 1) {
    const start = addMonths(currentMonthStart, -back);
    const end = addMonths(start, 1);
    windows.push({
      index: windows.length,
      periodStart: dateISO(start),
      label: new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', month: 'short', year: 'numeric' })
        .format(new Date(Date.UTC(start.year, start.month - 1, 1))),
      startsAt: zonedDayStartUtc(start, timezone),
      endsAt: zonedDayStartUtc(end, timezone),
    });
  }
  return windows;
}

function monthWindowValues(windows: MonthWindow[]): Prisma.Sql {
  return Prisma.join(
    windows.map(window => Prisma.sql`(${window.index}::int, ${utcTimestamp(window.startsAt)}, ${utcTimestamp(window.endsAt)})`),
    ', ',
  );
}

type SeriesRow = { idx: number; currency: string | null; amount: string | null };

/** Bucket raw (month, currency, amount) rows by month index, dropping nothing and summing nothing across currencies. */
function bucketSeries(rows: SeriesRow[], windowCount: number): TrendAmount[][] {
  const buckets: TrendAmount[][] = Array.from({ length: windowCount }, () => []);
  for (const row of rows) {
    const bucket = buckets[row.idx];
    if (!bucket) continue;
    bucket.push({ currency: row.currency, amount: toNumber(row.amount) });
  }
  return buckets;
}

/**
 * Four monthly series, each produced by ONE SQL aggregation over the whole
 * window. Nothing here sums a paginated page, and nothing here adds the series
 * together — see TREND_NOTE.
 *
 * Months are bucketed by joining against a VALUES list of pre-computed UTC
 * instants rather than by `date_trunc(... AT TIME ZONE ...)`, so the month
 * boundaries are exactly the branch-local boundaries this module computes
 * everywhere else, with no dependence on the database session's TimeZone.
 */
export async function monthlyRevenueTrend(
  context: RevenueScope,
  options: { months?: number; branchId?: string },
): Promise<MonthlyRevenueTrend> {
  const months = Math.min(24, Math.max(1, Math.trunc(options.months ?? 6)));
  // The caller's own branch restriction always wins over the requested one.
  const branchId = context.branchId ?? options.branchId;
  const zone = await resolveReportingZone(context.tenantId, branchId);
  const windows = monthWindows(new Date(), zone.timezone, months);
  const values = monthWindowValues(windows);
  const from = windows[0]!.startsAt;
  const to = windows[windows.length - 1]!.endsAt;
  const tenantId = context.tenantId;

  // Branch predicates. PaymentTransaction and Appointment have a NOT NULL
  // branchId, so a branch-scoped read is a plain equality. CampaignAttribution's
  // branchId is NULLABLE and a NULL there means a tenant-level outcome that
  // belongs to every branch — excluding those rows is how DepositRules went
  // invisible to branch-scoped users, so they are included deliberately.
  const txnBranch = branchId ? Prisma.sql`AND t."branchId" = ${branchId}::uuid` : Prisma.empty;
  const apptBranch = branchId ? Prisma.sql`AND a."branchId" = ${branchId}::uuid` : Prisma.empty;
  const attributionBranch = branchId
    ? Prisma.sql`AND (ca."branchId" = ${branchId}::uuid OR ca."branchId" IS NULL)`
    : Prisma.empty;

  const [collectedRows, attributedRows, appointmentRows] = await Promise.all([
    // Cash received. A refund is negative money in the month it was refunded,
    // which is why it is folded into this sum rather than reported beside it.
    db.$queryRaw<SeriesRow[]>(Prisma.sql`
      WITH windows(idx, starts_at, ends_at) AS (VALUES ${values})
      SELECT w.idx AS idx,
             t."currency" AS currency,
             SUM(CASE WHEN t."status" = 'refunded' THEN -t."amount" ELSE t."amount" END)::text AS amount
      FROM windows w
      JOIN "PaymentTransaction" t
        ON t."tenantId" = ${tenantId}::uuid
       AND COALESCE(t."receivedAt", t."createdAt") >= w.starts_at
       AND COALESCE(t."receivedAt", t."createdAt") <  w.ends_at
      WHERE t."status" IN ('succeeded', 'paid', 'refunded')
        AND COALESCE(t."receivedAt", t."createdAt") >= ${utcTimestamp(from)}
        AND COALESCE(t."receivedAt", t."createdAt") <  ${utcTimestamp(to)}
        ${txnBranch}
      GROUP BY w.idx, t."currency"
    `),
    // CampaignAttribution is RLS-enrolled, so it is read under tenant context
    // the same way loadOverview reads its RLS tables.
    runWithTenantContext(tenantId, tx => tx.$queryRaw<SeriesRow[]>(Prisma.sql`
      WITH windows(idx, starts_at, ends_at) AS (VALUES ${values})
      SELECT w.idx AS idx,
             ca."currency" AS currency,
             SUM(ca."attributedValue")::text AS amount
      FROM windows w
      JOIN "CampaignAttribution" ca
        ON ca."tenantId" = ${tenantId}::uuid
       AND ca."attributedAt" >= w.starts_at
       AND ca."attributedAt" <  w.ends_at
      WHERE ca."outcomeType" = 'paid'
        AND ca."attributedAt" >= ${utcTimestamp(from)}
        AND ca."attributedAt" <  ${utcTimestamp(to)}
        ${attributionBranch}
      GROUP BY w.idx, ca."currency"
    `)),
    // Booked and lost value share one scan of one table over one window. They
    // are separated by FILTER rather than by a second round trip; each is still
    // a database aggregate over every qualifying row, never a page sum.
    db.$queryRaw<Array<{ idx: number; booked: string | null; lost: string | null }>>(Prisma.sql`
      WITH windows(idx, starts_at, ends_at) AS (VALUES ${values})
      SELECT w.idx AS idx,
             COALESCE(SUM(a."value") FILTER (WHERE a."status" IN ('COMPLETED', 'ARRIVED')), 0)::text AS booked,
             COALESCE(SUM(a."value") FILTER (WHERE a."status" IN ('NO_SHOW', 'CANCELED')), 0)::text AS lost
      FROM windows w
      JOIN "Appointment" a
        ON a."tenantId" = ${tenantId}::uuid
       AND a."startsAt" >= w.starts_at
       AND a."startsAt" <  w.ends_at
      WHERE a."deletedAt" IS NULL
        AND a."status" IN ('COMPLETED', 'ARRIVED', 'NO_SHOW', 'CANCELED')
        AND a."startsAt" >= ${utcTimestamp(from)}
        AND a."startsAt" <  ${utcTimestamp(to)}
        ${apptBranch}
      GROUP BY w.idx
    `),
  ]);

  const collected = bucketSeries(collectedRows, windows.length);
  const attributed = bucketSeries(attributedRows, windows.length);
  const booked = new Map(appointmentRows.map(row => [Number(row.idx), row]));

  return {
    timezone: zone.timezone,
    timezoneScope: zone.scope,
    timezoneUniform: zone.uniform,
    branchId: branchId ?? null,
    months,
    note: TREND_NOTE,
    points: windows.map(window => {
      const appointments = booked.get(window.index);
      return {
        periodStart: window.periodStart,
        label: window.label,
        collected: collected[window.index] ?? [],
        campaignAttributed: attributed[window.index] ?? [],
        // currency: null is deliberate — see TrendAmount.
        bookedValue: [{ currency: null, amount: toNumber(appointments?.booked ?? 0) }],
        lostValue: [{ currency: null, amount: toNumber(appointments?.lost ?? 0) }],
      };
    }),
  };
}

// --- 3. Value by service ----------------------------------------------------

export type ServiceValueRow = {
  service: string;
  appointments: number;
  /** Booked list value of the appointments that happened. `Appointment.value` records no currency. */
  value: number;
  currency: null;
};

export type ValueByService = {
  from: string;
  to: string;
  timezone: string;
  timezoneScope: ReportingZone['scope'];
  timezoneUniform: boolean;
  branchId: string | null;
  rows: ServiceValueRow[];
  /** True when the tenant has more distinct services than SERVICE_MIX_LIMIT; the tail is not shown rather than silently folded in. */
  truncated: boolean;
  note: string;
};

/** A service mix with more entries than this is a data-quality problem, not a chart. Bounded read. */
const SERVICE_MIX_LIMIT = 100;

const SERVICE_MIX_NOTE =
  'Booked list value of appointments with status COMPLETED or ARRIVED, by Appointment.service. This is what was on the '
  + 'schedule, not what was collected — compare it with /v1/revenue/trend collected, never substitute it.';

/**
 * Service mix over an explicit window. One `groupBy`, never a fold over
 * `GET /appointments?limit=...`: the paginated list endpoint caps at 100 rows
 * and a tenant with more appointments than that would have had its chart
 * computed from an arbitrary slice.
 */
export async function valueByService(
  context: RevenueScope,
  options: { from?: Date; to?: Date; branchId?: string },
): Promise<ValueByService> {
  const branchId = context.branchId ?? options.branchId;
  const zone = await resolveReportingZone(context.tenantId, branchId);
  const today = localDateIn(new Date(), zone.timezone);
  const monthStart = { ...today, day: 1 };
  // Default window: the current calendar month in the clinic's zone.
  const from = options.from ?? zonedDayStartUtc(monthStart, zone.timezone);
  const to = options.to ?? zonedDayStartUtc(addMonths(monthStart, 1), zone.timezone);

  const grouped = await db.appointment.groupBy({
    by: ['service'],
    where: {
      tenantId: context.tenantId,
      ...(branchId ? { branchId } : {}),
      deletedAt: null,
      status: { in: ['COMPLETED', 'ARRIVED'] },
      startsAt: { gte: from, lt: to },
    },
    _sum: { value: true },
    _count: { _all: true },
    orderBy: { _sum: { value: 'desc' } },
    take: SERVICE_MIX_LIMIT + 1,
  });

  const truncated = grouped.length > SERVICE_MIX_LIMIT;
  return {
    from: from.toISOString(),
    to: to.toISOString(),
    timezone: zone.timezone,
    timezoneScope: zone.scope,
    timezoneUniform: zone.uniform,
    branchId: branchId ?? null,
    truncated,
    note: SERVICE_MIX_NOTE,
    rows: (truncated ? grouped.slice(0, SERVICE_MIX_LIMIT) : grouped).map(row => ({
      service: row.service,
      appointments: row._count._all,
      value: toNumber(row._sum.value),
      currency: null,
    })),
  };
}

// --- 4. Provider metrics ----------------------------------------------------

export type ProviderMoney = { currency: string; amount: number };

export type ProviderMetrics = {
  providerProfileId: string;
  /** The provider's own branch zone — two providers in the same response may have different ones. */
  timezone: string;
  appointmentsToday: number;
  appointmentsThisMonth: number;
  /** Booked minutes / available minutes for the current calendar month, 0..1. null when the provider has no active availability. */
  utilization: number | null;
  /** Always null today — see PROVIDER_METRIC_REASONS.rating. */
  rating: number | null;
  /** Always null today — see PROVIDER_METRIC_REASONS.reviewCount. */
  reviewCount: number | null;
  /** Per-currency money received against this provider's appointments this month. null when the tenant has no payments data at all. */
  revenueThisMonth: ProviderMoney[] | null;
  /** Share of this provider's patients who completed more than one appointment, 0..1. null when they have no completed appointments. */
  repeatVisitRate: number | null;
  /** Share of completed appointments followed by another booking for the same patient within 90 days, 0..1. null when no appointment's window has closed yet. */
  followUpRate: number | null;
  /** Per-metric reason a metric is null. A metric that is present never appears here. */
  unavailable: Record<string, string>;
};

/**
 * Why a metric can be null, in the words the UI should use.
 *
 * `rating` and `reviewCount` are permanently null and that is the correct
 * answer, not a gap to be filled later by something clever. `Review` has a
 * nullable `branchId` and NO `providerProfileId`: the database records that a
 * clinic received a review, never which clinician it was about. Distributing a
 * branch's reviews across the clinicians who work there would attach a stranger's
 * three-star opinion to a named doctor's profile. That is fabrication about a
 * real person, and it is worse than showing nothing. If per-clinician ratings
 * are wanted, `Review` needs a provider link and a writer that populates it.
 */
export const PROVIDER_METRIC_REASONS = {
  utilization: 'No active availability is configured for this provider, so there is no capacity to measure against.',
  rating: 'Reviews are recorded per branch, not per clinician — this system cannot attribute a review to an individual provider.',
  reviewCount: 'Reviews are recorded per branch, not per clinician — this system cannot attribute a review to an individual provider.',
  revenueThisMonth: 'No payment transactions exist for this tenant, so no revenue can be attributed to any provider.',
  repeatVisitRate: 'This provider has no completed appointments, so there is no patient base to measure repeat visits against.',
  followUpRate: 'No completed appointment of this provider has had its full 90-day follow-up window elapse yet.',
} as const;

/** A follow-up is only measurable once its window has closed; older than this and the appointment stops being interesting. */
const FOLLOW_UP_WINDOW_DAYS = 90;
const FOLLOW_UP_LOOKBACK_DAYS = 365;

/**
 * Statuses that occupied the provider's calendar. A NO_SHOW consumed the slot
 * as surely as a completed visit did — the clinician was sitting there — so it
 * counts toward booked minutes. CANCELED released the slot and WAITLIST never
 * held one, so neither does.
 */
const OCCUPYING_STATUSES = Prisma.raw(`'CONFIRMED', 'RISKY', 'ARRIVED', 'COMPLETED', 'NO_SHOW'`);

/**
 * Derives every provider metric live. Reads none of ProviderProfile's stored
 * metric columns — they have no writer and their defaults are not measurements.
 *
 * Bounded by construction: the caller passes the ids of one page of providers.
 */
export async function providerMetrics(
  context: RevenueScope,
  options: { branchId?: string; providerProfileIds: string[] },
): Promise<Map<string, ProviderMetrics>> {
  const result = new Map<string, ProviderMetrics>();
  const ids = [...new Set(options.providerProfileIds)];
  if (ids.length === 0) return result;
  const branchId = context.branchId ?? options.branchId;
  const tenantId = context.tenantId;

  const providers = await db.providerProfile.findMany({
    where: { id: { in: ids }, tenantId, ...(branchId ? { branchId } : {}) },
    select: { id: true, branch: { select: { timezone: true } } },
    take: ids.length,
  });
  if (providers.length === 0) return result;

  const now = new Date();
  // Each provider's day and month are cut in ITS OWN branch's zone. A tenant
  // with a London and a Sydney clinic does not have one "today".
  const scopes = providers.map(provider => {
    const timezone = safeTimezone(provider.branch.timezone);
    const today = localDateIn(now, timezone);
    const monthStart = { ...today, day: 1 };
    const monthEnd = addMonths(monthStart, 1);
    return {
      id: provider.id,
      timezone,
      monthStartLocal: monthStart,
      monthEndLocal: monthEnd,
      dayStart: zonedDayStartUtc(today, timezone),
      dayEnd: zonedDayStartUtc(addDays(today, 1), timezone),
      monthStart: zonedDayStartUtc(monthStart, timezone),
      monthEnd: zonedDayStartUtc(monthEnd, timezone),
    };
  });

  const scopeValues = Prisma.join(
    scopes.map(scope => Prisma.sql`(
      ${scope.id}::uuid,
      ${utcTimestamp(scope.dayStart)},
      ${utcTimestamp(scope.dayEnd)},
      ${utcTimestamp(scope.monthStart)},
      ${utcTimestamp(scope.monthEnd)}
    )`),
    ', ',
  );
  const idList = Prisma.join(scopes.map(scope => Prisma.sql`${scope.id}::uuid`), ', ');
  const followUpCutoff = new Date(now.getTime() - FOLLOW_UP_WINDOW_DAYS * 86_400_000);
  const followUpLookback = new Date(followUpCutoff.getTime() - FOLLOW_UP_LOOKBACK_DAYS * 86_400_000);

  const [countRows, availabilityRows, revenueRows, tenantPaymentCount, timeOffRows, repeatRows, followUpRows] = await Promise.all([
    // Appointment counts and occupied minutes, one aggregate for every provider.
    db.$queryRaw<Array<{ provider_id: string; today_count: number; month_count: number; booked_minutes: number }>>(Prisma.sql`
      WITH scope(provider_id, day_start, day_end, month_start, month_end) AS (VALUES ${scopeValues})
      SELECT s.provider_id AS provider_id,
             COUNT(a."id") FILTER (WHERE a."startsAt" >= s.day_start AND a."startsAt" < s.day_end)::int AS today_count,
             COUNT(a."id")::int AS month_count,
             COALESCE(SUM(EXTRACT(EPOCH FROM (a."endsAt" - a."startsAt")) / 60)
                      FILTER (WHERE a."status" IN (${OCCUPYING_STATUSES})), 0)::float8 AS booked_minutes
      FROM scope s
      LEFT JOIN "Appointment" a
        ON a."providerProfileId" = s.provider_id
       AND a."tenantId" = ${tenantId}::uuid
       AND a."deletedAt" IS NULL
       AND a."startsAt" >= s.month_start
       AND a."startsAt" <  s.month_end
      GROUP BY s.provider_id
    `),
    // Weekly capacity template. Turned into monthly minutes in JS, where the
    // number of each weekday in the provider's local month is already known.
    db.$queryRaw<Array<{ provider_id: string; day_of_week: number; minutes: number }>>(Prisma.sql`
      SELECT "providerProfileId" AS provider_id,
             "dayOfWeek" AS day_of_week,
             SUM(GREATEST("endMinute" - "startMinute", 0))::int AS minutes
      FROM "ProviderAvailability"
      WHERE "tenantId" = ${tenantId}::uuid
        AND "active" = true
        AND "providerProfileId" IN (${idList})
      GROUP BY 1, 2
    `),
    // Money received against this provider's appointments, per currency.
    db.$queryRaw<Array<{ provider_id: string; currency: string; amount: string | null }>>(Prisma.sql`
      WITH scope(provider_id, day_start, day_end, month_start, month_end) AS (VALUES ${scopeValues})
      SELECT s.provider_id AS provider_id,
             t."currency" AS currency,
             -- Net of refunds, matching the trend's definition at monthlyRevenueTrend.
             -- Gross here would have made a clinician's figure disagree with the
             -- collected line on /revenue for the same money.
             SUM(CASE WHEN t."status" = 'refunded' THEN -t."amount" ELSE t."amount" END)::text AS amount
      FROM scope s
      JOIN "Appointment" a
        ON a."providerProfileId" = s.provider_id
       AND a."tenantId" = ${tenantId}::uuid
       AND a."deletedAt" IS NULL
      JOIN "PaymentTransaction" t
        ON t."appointmentId" = a."id"
       AND t."tenantId" = ${tenantId}::uuid
       AND t."status" IN ('succeeded', 'paid', 'refunded')
       AND COALESCE(t."receivedAt", t."createdAt") >= s.month_start
       AND COALESCE(t."receivedAt", t."createdAt") <  s.month_end
      GROUP BY s.provider_id, t."currency"
    `),
    // "No money attributed" and "this tenant has never used payments" look
    // identical in the query above and mean completely different things. This
    // is how they are told apart: zero here means the metric is unavailable,
    // not that the provider earned nothing.
    db.paymentTransaction.count({ where: { tenantId }, take: 1 }),
    // Approved leave, so a clinician who was away is not measured against the
    // capacity of a month they were never available for.
    db.providerTimeOff.findMany({
      where: {
        tenantId,
        providerProfileId: { in: scopes.map(scope => scope.id) },
        startsAt: { lt: new Date(Math.max(...scopes.map(scope => scope.monthEnd.getTime()))) },
        endsAt: { gt: new Date(Math.min(...scopes.map(scope => scope.monthStart.getTime()))) },
      },
      select: { providerProfileId: true, startsAt: true, endsAt: true },
    }),
    // Repeat visits are a lifetime property of a clinician's patient base, so
    // this aggregate is deliberately not windowed.
    db.$queryRaw<Array<{ provider_id: string; patients: number; repeat_patients: number }>>(Prisma.sql`
      WITH per_patient AS (
        SELECT a."providerProfileId" AS provider_id, a."patientId" AS patient_id, COUNT(*) AS visits
        FROM "Appointment" a
        WHERE a."tenantId" = ${tenantId}::uuid
          AND a."providerProfileId" IN (${idList})
          AND a."deletedAt" IS NULL
          AND a."status" = 'COMPLETED'
        GROUP BY 1, 2
      )
      SELECT provider_id,
             COUNT(*)::int AS patients,
             COUNT(*) FILTER (WHERE visits > 1)::int AS repeat_patients
      FROM per_patient
      GROUP BY provider_id
    `),
    // Only appointments whose 90-day window has fully elapsed are eligible: an
    // appointment from last week has not "failed" to be followed up, it simply
    // has not had the chance yet, and counting it would drive every active
    // clinician's rate toward zero.
    db.$queryRaw<Array<{ provider_id: string; completed: number; followed: number }>>(Prisma.sql`
      SELECT a."providerProfileId" AS provider_id,
             COUNT(*)::int AS completed,
             COUNT(*) FILTER (WHERE EXISTS (
               SELECT 1 FROM "Appointment" n
               WHERE n."tenantId" = a."tenantId"
                 AND n."patientId" = a."patientId"
                 AND n."id" <> a."id"
                 AND n."deletedAt" IS NULL
                 AND n."startsAt" >  a."startsAt"
                 AND n."startsAt" <= a."startsAt" + ${`${FOLLOW_UP_WINDOW_DAYS} days`}::interval
             ))::int AS followed
      FROM "Appointment" a
      WHERE a."tenantId" = ${tenantId}::uuid
        AND a."providerProfileId" IN (${idList})
        AND a."deletedAt" IS NULL
        AND a."status" = 'COMPLETED'
        AND a."startsAt" <  ${utcTimestamp(followUpCutoff)}
        AND a."startsAt" >= ${utcTimestamp(followUpLookback)}
      GROUP BY 1
    `),
  ]);

  const counts = new Map(countRows.map(row => [row.provider_id, row]));
  const repeats = new Map(repeatRows.map(row => [row.provider_id, row]));
  const followUps = new Map(followUpRows.map(row => [row.provider_id, row]));
  const availabilityByProvider = new Map<string, Map<number, number>>();
  for (const row of availabilityRows) {
    const byDay = availabilityByProvider.get(row.provider_id) ?? new Map<number, number>();
    byDay.set(Number(row.day_of_week), (byDay.get(Number(row.day_of_week)) ?? 0) + Number(row.minutes));
    availabilityByProvider.set(row.provider_id, byDay);
  }
  const revenueByProvider = new Map<string, ProviderMoney[]>();
  for (const row of revenueRows) {
    const list = revenueByProvider.get(row.provider_id) ?? [];
    list.push({ currency: row.currency, amount: toNumber(row.amount) });
    revenueByProvider.set(row.provider_id, list);
  }
  const tenantHasPayments = tenantPaymentCount > 0;
  const timeOffByProvider = new Map<string, Array<{ startsAt: Date; endsAt: Date }>>();
  for (const row of timeOffRows) {
    const list = timeOffByProvider.get(row.providerProfileId) ?? [];
    list.push({ startsAt: row.startsAt, endsAt: row.endsAt });
    timeOffByProvider.set(row.providerProfileId, list);
  }

  for (const scope of scopes) {
    const unavailable: Record<string, string> = {};
    const count = counts.get(scope.id);

    // Capacity: sum the weekly template over the weekdays this local month
    // actually contains, so a 31-day month is not measured against a 28-day one.
    //
    // Approved leave is removed from the denominator. Without this, a clinician
    // on two weeks' leave is measured against a full month of capacity and
    // published at roughly half the utilisation they earned — an adverse number
    // beside a named person, caused by the system not knowing they were away.
    //
    // A day that leave touches at all contributes no capacity. That is exact for
    // whole-day leave, which is the ordinary case, and for a half day it
    // over-deducts — which can only raise the figure, never depress it. The bias
    // is deliberately on the side that cannot slander someone, and utilisation
    // is clamped at 100% below.
    const availability = availabilityByProvider.get(scope.id);
    const leave = timeOffByProvider.get(scope.id) ?? [];
    let availableMinutes = 0;
    if (availability) {
      for (let day = { ...scope.monthStartLocal }; dateISO(day) < dateISO(scope.monthEndLocal); day = addDays(day, 1)) {
        const dayMinutes = availability.get(dayOfWeek(day)) ?? 0;
        if (dayMinutes === 0) continue;
        const dayStart = zonedDayStartUtc(day, scope.timezone);
        const dayEnd = zonedDayStartUtc(addDays(day, 1), scope.timezone);
        const onLeave = leave.some(range => range.startsAt < dayEnd && range.endsAt > dayStart);
        if (!onLeave) availableMinutes += dayMinutes;
      }
    }
    // Unknown is not zero: a provider with no availability rows has an unknown
    // denominator, and 0/0 must not render as "0% utilized" beside their name.
    let utilization: number | null = null;
    if (availableMinutes > 0) {
      utilization = Math.min(1, (count?.booked_minutes ?? 0) / availableMinutes);
    } else {
      unavailable.utilization = availability && availability.size > 0
        ? 'This provider was on approved leave for every working day of the month, so there is no capacity to measure against.'
        : PROVIDER_METRIC_REASONS.utilization;
    }

    const revenueThisMonth = tenantHasPayments ? (revenueByProvider.get(scope.id) ?? []) : null;
    if (revenueThisMonth === null) unavailable.revenueThisMonth = PROVIDER_METRIC_REASONS.revenueThisMonth;

    const repeat = repeats.get(scope.id);
    let repeatVisitRate: number | null = null;
    if (repeat && repeat.patients > 0) repeatVisitRate = repeat.repeat_patients / repeat.patients;
    else unavailable.repeatVisitRate = PROVIDER_METRIC_REASONS.repeatVisitRate;

    const followUp = followUps.get(scope.id);
    let followUpRate: number | null = null;
    if (followUp && followUp.completed > 0) followUpRate = followUp.followed / followUp.completed;
    else unavailable.followUpRate = PROVIDER_METRIC_REASONS.followUpRate;

    unavailable.rating = PROVIDER_METRIC_REASONS.rating;
    unavailable.reviewCount = PROVIDER_METRIC_REASONS.reviewCount;

    result.set(scope.id, {
      providerProfileId: scope.id,
      timezone: scope.timezone,
      appointmentsToday: count?.today_count ?? 0,
      appointmentsThisMonth: count?.month_count ?? 0,
      utilization,
      rating: null,
      reviewCount: null,
      revenueThisMonth,
      repeatVisitRate,
      followUpRate,
      unavailable,
    });
  }

  return result;
}
