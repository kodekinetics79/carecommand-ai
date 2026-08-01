export interface CivilDateOption { value: string; label: string }

export function civilDateInTimezone(instant: Date, timezone: string): string {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(instant);
  const value = (type: Intl.DateTimeFormatPartTypes) => parts.find(part => part.type === type)?.value;
  const year = value('year');
  const month = value('month');
  const day = value('day');
  if (!year || !month || !day) throw new Error(`Unable to resolve civil date in ${timezone}`);
  return `${year}-${month}-${day}`;
}

export function addCivilDays(dateISO: string, days: number): string {
  const [year, month, day] = dateISO.split('-').map(Number);
  const anchor = new Date(Date.UTC(year!, month! - 1, day! + days));
  return anchor.toISOString().slice(0, 10);
}

export function clinicCivilDateOptions(instant: Date, timezone: string | null): CivilDateOption[] {
  // A multi-zone "all branches" view has no honest single Today/Tomorrow.
  // Anchor its explicit dates in UTC and label them as civil dates only.
  const base = civilDateInTimezone(instant, timezone ?? 'UTC');
  return [0, 1, 2].map(offset => {
    const value = addCivilDays(base, offset);
    return {
      value,
      label: timezone ? (offset === 0 ? 'Today' : offset === 1 ? 'Tomorrow' : value) : value,
    };
  });
}
