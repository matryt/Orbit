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
    return date.toLocaleTimeString(locale ?? [], { hour: '2-digit', minute: '2-digit' });
  }
  return date.toLocaleDateString(locale ?? [], { month: 'short', day: 'numeric', year: 'numeric' });
}

/** Full local date and time, for tooltips. */
export function formatDateTimeFull(
  isoString: string | null | undefined,
  locale?: string
): string | undefined {
  if (!isoString) return undefined;
  const date = new Date(isoString);
  if (Number.isNaN(date.getTime())) return undefined;
  return date.toLocaleString(locale ?? []);
}
