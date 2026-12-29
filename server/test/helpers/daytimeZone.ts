/** A fixed-offset IANA zone in which the local clock currently reads `hour`. */
export function zoneWhereHourIs(hour: number): string {
  let offset = (hour - new Date().getUTCHours() + 24) % 24;
  if (offset > 14) offset -= 24;
  // POSIX sign is inverted: Etc/GMT-3 is UTC+3.
  return offset === 0 ? 'Etc/GMT' : `Etc/GMT${offset > 0 ? '-' : '+'}${Math.abs(offset)}`;
}

/** Campaign sends are held in quiet hours; dispatch tests need a midday clinic. */
export const DAYTIME_ZONE = zoneWhereHourIs(12);
