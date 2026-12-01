/** Longest validity accepted by S3 SigV4 presigned URLs (7 days). */
export const MAX_PRESIGN_SECONDS = 7 * 24 * 60 * 60;

export type DurationUnit = 'minutes' | 'hours' | 'days';

export const UNIT_SECONDS: Record<DurationUnit, number> = {
  minutes: 60,
  hours: 60 * 60,
  days: 24 * 60 * 60,
};

export interface DurationPreset {
  label: string;
  seconds: number;
}

export const DURATION_PRESETS: DurationPreset[] = [
  { label: '15 min', seconds: 15 * 60 },
  { label: '1 h', seconds: 60 * 60 },
  { label: '24 h', seconds: 24 * 60 * 60 },
  { label: '7 jours', seconds: MAX_PRESIGN_SECONDS },
];

/**
 * Converts a user-entered amount + unit into seconds.
 * Returns an error message (French, shown in the UI) when the value is invalid or exceeds 7 days.
 */
export function parseDuration(
  amount: string,
  unit: DurationUnit
): { seconds: number } | { error: string } {
  const trimmed = amount.trim();
  if (!/^\d+$/.test(trimmed)) {
    return { error: 'Saisissez un nombre entier positif' };
  }
  const value = Number(trimmed);
  if (value <= 0) {
    return { error: 'La durée doit être supérieure à zéro' };
  }
  const seconds = value * UNIT_SECONDS[unit];
  if (seconds > MAX_PRESIGN_SECONDS) {
    return { error: 'La durée maximale autorisée par S3 est de 7 jours' };
  }
  return { seconds };
}

/** Human-readable French label for a duration in seconds (e.g. "2 jours 3 h"). */
export function formatDuration(seconds: number): string {
  const days = Math.floor(seconds / UNIT_SECONDS.days);
  const hours = Math.floor((seconds % UNIT_SECONDS.days) / UNIT_SECONDS.hours);
  const minutes = Math.floor((seconds % UNIT_SECONDS.hours) / UNIT_SECONDS.minutes);
  const parts: string[] = [];
  if (days) parts.push(`${days} jour${days > 1 ? 's' : ''}`);
  if (hours) parts.push(`${hours} h`);
  if (minutes) parts.push(`${minutes} min`);
  return parts.length ? parts.join(' ') : `${seconds} s`;
}
