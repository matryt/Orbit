/** Longest validity accepted by S3 SigV4 presigned URLs (7 days). */
export const MAX_PRESIGN_SECONDS = 7 * 24 * 60 * 60;

export type DurationUnit = 'minutes' | 'hours' | 'days';

export const UNIT_SECONDS: Record<DurationUnit, number> = {
  minutes: 60,
  hours: 60 * 60,
  days: 24 * 60 * 60,
};

/** Translatable duration fragment (key in the `modals` namespace, pluralised on `count`). */
export interface DurationLabel {
  key: 'shareLink.duration.days' | 'shareLink.duration.hours' | 'shareLink.duration.minutes' | 'shareLink.duration.seconds';
  params: { count: number };
}

/** Translatable duration validation error (key in the `modals` namespace). */
export interface DurationError {
  key: 'shareLink.errors.notInteger' | 'shareLink.errors.notPositive' | 'shareLink.errors.tooLong';
}

export interface DurationPreset {
  label: DurationLabel;
  seconds: number;
}

export const DURATION_PRESETS: DurationPreset[] = [
  { label: { key: 'shareLink.duration.minutes', params: { count: 15 } }, seconds: 15 * 60 },
  { label: { key: 'shareLink.duration.hours', params: { count: 1 } }, seconds: 60 * 60 },
  { label: { key: 'shareLink.duration.hours', params: { count: 24 } }, seconds: 24 * 60 * 60 },
  { label: { key: 'shareLink.duration.days', params: { count: 7 } }, seconds: MAX_PRESIGN_SECONDS },
];

/**
 * Converts a user-entered amount + unit into seconds.
 * Returns a translatable error when the value is invalid or exceeds 7 days.
 */
export function parseDuration(
  amount: string,
  unit: DurationUnit
): { seconds: number } | { error: DurationError } {
  const trimmed = amount.trim();
  if (!/^\d+$/.test(trimmed)) {
    return { error: { key: 'shareLink.errors.notInteger' } };
  }
  const value = Number(trimmed);
  if (value <= 0) {
    return { error: { key: 'shareLink.errors.notPositive' } };
  }
  const seconds = value * UNIT_SECONDS[unit];
  if (seconds > MAX_PRESIGN_SECONDS) {
    return { error: { key: 'shareLink.errors.tooLong' } };
  }
  return { seconds };
}

/**
 * Splits a duration in seconds into translatable fragments, largest unit first
 * (e.g. 2 days 3 h). The caller translates each fragment and joins them with a space.
 */
export function formatDuration(seconds: number): DurationLabel[] {
  const days = Math.floor(seconds / UNIT_SECONDS.days);
  const hours = Math.floor((seconds % UNIT_SECONDS.days) / UNIT_SECONDS.hours);
  const minutes = Math.floor((seconds % UNIT_SECONDS.hours) / UNIT_SECONDS.minutes);
  const parts: DurationLabel[] = [];
  if (days) parts.push({ key: 'shareLink.duration.days', params: { count: days } });
  if (hours) parts.push({ key: 'shareLink.duration.hours', params: { count: hours } });
  if (minutes) parts.push({ key: 'shareLink.duration.minutes', params: { count: minutes } });
  return parts.length ? parts : [{ key: 'shareLink.duration.seconds', params: { count: seconds } }];
}
