/**
 * A church's wall clock. Times are stored as instants and read and written on the
 * clock of `Church.timezone`, wherever the server or the person looking is.
 * A zone that is empty or unknown means the clock of the machine running this.
 * Safe to import in the browser.
 */

const DAY = 86_400_000;
const WALL = String.raw`(\d{4})-(\d\d)-(\d\d)T(\d\d):(\d\d)(?::(\d\d)(?:\.\d+)?)?`;
const WALL_TIME = new RegExp(`^${WALL}$`);
const TIME_VALUE = new RegExp(`^${WALL}(?:Z|[+-]\\d\\d:?\\d\\d)?$`);

export const BAD_TIME = "Check the date and time and try again.";

/** A wall time, or one that says its offset: nothing is left to the server's clock. */
export const isTimeValue = (value: string) => TIME_VALUE.test(value);

export function zoneOrUndefined(zone: string | null | undefined): string | undefined {
  if (!zone) return undefined;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: zone });
    return zone;
  } catch {
    return undefined;
  }
}

export function formatIn(
  zone: string | null | undefined,
  date: Date,
  options: Intl.DateTimeFormatOptions,
  locale: string | string[] = "en-US",
): string {
  const text = new Intl.DateTimeFormat(locale, {
    ...options,
    timeZone: zoneOrUndefined(zone),
  }).format(date);
  // Newer ICU puts a narrow no-break space before AM and PM.
  return text.replaceAll("\u202f", " ");
}

/** "YYYY-MM-DDTHH:MM" as the church's clock shows that instant. */
export function wallTime(date: Date, zone: string | null | undefined): string {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: zoneOrUndefined(zone),
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  }).formatToParts(date);
  const part = (type: string) => parts.find((p) => p.type === type)?.value ?? "";
  return `${part("year")}-${part("month")}-${part("day")}T${part("hour")}:${part("minute")}`;
}

/**
 * The instant a wall time names. A time the clocks skip moves forward by the gap;
 * a time that happens twice is the first one. A value that carries its own offset,
 * or is no wall time at all, is read as it stands.
 */
export function instantOf(value: string, zone: string | null | undefined): Date {
  const timeZone = zoneOrUndefined(zone);
  const match = WALL_TIME.exec(value);
  if (!timeZone || !match) return new Date(value);
  const [y = 0, mo = 1, d = 1, h = 0, mi = 0, s = 0] = match.slice(1).map((n) => Number(n ?? 0));
  const asUtc = Date.UTC(y, mo - 1, d, h, mi, s);
  const offset = (t: number) => Date.parse(`${wallTime(new Date(t), timeZone)}Z`) - floorMinute(t);
  // The offsets a day either side are the only two that can apply.
  const before = asUtc - offset(asUtc - DAY);
  const after = asUtc - offset(asUtc + DAY);
  const real = [before, after].filter((t) => floorMinute(t) + offset(t) === floorMinute(asUtc));
  return new Date(real.length > 0 ? Math.min(...real) : before);
}

const floorMinute = (t: number) => t - (((t % 60_000) + 60_000) % 60_000);

/** "YYYY-MM-DD" moved by whole days. */
export function addDays(day: string, days: number): string {
  return new Date(Date.parse(`${day}T00:00Z`) + days * DAY).toISOString().slice(0, 10);
}

export const churchDay = (date: Date, zone: string | null | undefined) =>
  wallTime(date, zone).slice(0, 10);

/** Midnight on the church's clock at the start of the day holding `date`, moved by `days`. */
export function startOfDay(date: Date, zone: string | null | undefined, days = 0): Date {
  return instantOf(`${addDays(churchDay(date, zone), days)}T00:00`, zone);
}

/** Sunday of the week, and the first of the month, holding `date`. */
export function startOfWeek(date: Date, zone: string | null | undefined): Date {
  const weekday = new Date(`${churchDay(date, zone)}T00:00Z`).getUTCDay();
  return startOfDay(date, zone, -weekday);
}

export function startOfMonth(date: Date, zone: string | null | undefined): Date {
  return startOfDay(date, zone, 1 - Number(churchDay(date, zone).slice(8)));
}
