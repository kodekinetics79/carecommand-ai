// Money and number formatting. CareCommand serves US clinics, so it is fixed
// rather than a per-browser setting: a picker could relabel a dollar amount with
// another currency's symbol without converting it.
export const getCurrency = (): string => 'USD';
export const getCurrencyLocale = (): string => 'en-US';
export const getLocale = (): string => 'en-US';
