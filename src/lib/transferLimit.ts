/** Number of transfers running at the same time, chosen in the settings. */

export const TRANSFER_LIMIT_STORAGE_KEY = 'orbit_max_transfers';
export const MIN_TRANSFER_LIMIT = 1;
export const MAX_TRANSFER_LIMIT = 10;
export const DEFAULT_TRANSFER_LIMIT = 8;

export const TRANSFER_LIMIT_OPTIONS = Array.from(
  { length: MAX_TRANSFER_LIMIT - MIN_TRANSFER_LIMIT + 1 },
  (_, i) => MIN_TRANSFER_LIMIT + i
);

/**
 * Each transfer with a Kubernetes container runs its own `kubectl exec`, which weighs on the
 * cluster's API server. More at once has not been tried on a real cluster.
 */
export const KUBERNETES_TRANSFER_LIMIT = 3;

type LimitStorage = Pick<Storage, 'getItem' | 'setItem'>;

function defaultStorage(): LimitStorage | null {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

/** A missing or damaged value gives the default, so that transfers can always start. */
export function parseTransferLimit(raw: string | null | undefined): number {
  const value = raw ? Number(raw) : NaN;
  return TRANSFER_LIMIT_OPTIONS.includes(value) ? value : DEFAULT_TRANSFER_LIMIT;
}

export function loadTransferLimit(storage: LimitStorage | null = defaultStorage()): number {
  try {
    return parseTransferLimit(storage?.getItem(TRANSFER_LIMIT_STORAGE_KEY));
  } catch {
    return DEFAULT_TRANSFER_LIMIT;
  }
}

export function saveTransferLimit(limit: number, storage: LimitStorage | null = defaultStorage()): void {
  try {
    storage?.setItem(TRANSFER_LIMIT_STORAGE_KEY, String(limit));
  } catch {
    // Ignore quota / disabled storage errors.
  }
}
