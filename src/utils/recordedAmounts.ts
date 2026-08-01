/**
 * Monetary-looking analytics records such as RevenueSnapshot, Opportunity,
 * RevenueLeak, Campaign, and appointment scheduled value do not currently
 * persist a currency. Never apply a user-selected currency symbol to those
 * numbers because that would relabel, not convert, the underlying amount.
 */
export function formatRecordedAmount(value: number): string {
  return `${new Intl.NumberFormat('en-US', { maximumFractionDigits: 2 }).format(value)} · currency unspecified`;
}

export function formatRecordedAmountCompact(value: number): string {
  return `${new Intl.NumberFormat('en-US', { notation: 'compact', maximumFractionDigits: 1 }).format(value)} · currency unspecified`;
}
