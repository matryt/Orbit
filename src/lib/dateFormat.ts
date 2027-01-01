const FORMATS = {
  time: { hour: '2-digit', minute: '2-digit' },
  date: { month: 'short', day: 'numeric', year: 'numeric' },
  full: { year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric' },
} satisfies Record<string, Intl.DateTimeFormatOptions>;

const formatters = new Map<string, Intl.DateTimeFormat>();

/**
 * Same result as `date.toLocaleString()`, which builds a formatter on each call: most of the time
 * spent drawing a folder of a thousand files.
 *
 * A formatter keeps the time zone it was created in, which the user can change while Orbit runs.
 * These all work in UTC, on a date shifted by the local offset.
 */
function format(date: Date, style: keyof typeof FORMATS, locale?: string): string {
  const key = `${style}|${locale ?? ''}`;
  let formatter = formatters.get(key);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat(locale, { ...FORMATS[style], timeZone: 'UTC' });
    formatters.set(key, formatter);
  }
  return formatter.format(date.getTime() - date.getTimezoneOffset() * 60_000);
}

/**
 * Formats a file modification timestamp for the explorer columns.
 *
 * Only timestamps from the current calendar day (in local time) are shown as a bare time;
 * anything older, or in the future (clock skew), shows the full date so it can never be
 * mistaken for "today". Empty or unparsable values (S3 virtual folders, servers that omit
 * mtime) render as a placeholder.
 *
 * `locale` is the active UI language; omitted, the system locale is used.
 */
export function formatDate(
  isoString: string | null | undefined,
  now: Date = new Date(),
  locale?: string
): string {
  if (!isoString) return '--';
  const date = new Date(isoString);
  if (Number.isNaN(date.getTime())) return '--';

  const isToday =
    date.getTime() <= now.getTime() &&
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate();

  if (isToday) {
    return format(date, 'time', locale);
  }
  return format(date, 'date', locale);
}

/** Full local date and time, for tooltips. */
export function formatDateTimeFull(
  isoString: string | null | undefined,
  locale?: string
): string | undefined {
  if (!isoString) return undefined;
  const date = new Date(isoString);
  if (Number.isNaN(date.getTime())) return undefined;
  return format(date, 'full', locale);
}
