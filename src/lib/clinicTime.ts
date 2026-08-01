import { useEffect, useMemo, useState } from 'react';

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

/** Milliseconds until the next civil-date boundary in a clinic timezone. */
export function millisecondsUntilNextCivilDate(instant: Date, timezone: string | null): number {
  const zone = timezone ?? 'UTC';
  const currentDate = civilDateInTimezone(instant, zone);
  const start = instant.getTime();
  let low = start;
  let high = start + 30 * 60 * 60 * 1000;
  while (high - low > 1) {
    const middle = low + Math.floor((high - low) / 2);
    if (civilDateInTimezone(new Date(middle), zone) === currentDate) low = middle;
    else high = middle;
  }
  return Math.max(1, high - start);
}

/**
 * Calendar state follows clinic midnight until the operator deliberately picks
 * a date. A later zone load or clock rollover never overwrites that choice.
 */
export function useClinicCalendarDate(timezone: string | null) {
  const [clock, setClock] = useState(() => new Date());
  const [chosenDate, setChosenDate] = useState<string | null>(null);
  const dateOptions = useMemo(() => clinicCivilDateOptions(clock, timezone), [clock, timezone]);
  const selectedDate = chosenDate ?? dateOptions[0]!.value;

  useEffect(() => {
    const delay = millisecondsUntilNextCivilDate(new Date(), timezone);
    const timer = globalThis.setTimeout(() => setClock(new Date()), delay);
    return () => globalThis.clearTimeout(timer);
  }, [clock, timezone]);

  return { dateOptions, selectedDate, chooseDate: setChosenDate };
}
