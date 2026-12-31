import type { TransferItem } from '../types';

/** Maximum number of transfers running at the same time. */
export const MAX_CONCURRENT_TRANSFERS = 3;

export type TransferStatus = TransferItem['status'];

type SchedulableTransfer = Pick<TransferItem, 'status' | 'direction' | 'remotePath' | 'localPath'> &
  Partial<Pick<TransferItem, 'profileId' | 'inFlight'>>;

/**
 * Identifies the file a transfer writes. Local paths are compared case-insensitively
 * (APFS / NTFS defaults) and with `\\` and `/` treated alike (Windows accepts both);
 * remote paths are kept as-is and scoped to their profile.
 */
export function destinationKey(tx: SchedulableTransfer): string {
  return tx.direction === 'upload'
    ? `up:${tx.profileId ?? ''}:${tx.remotePath}`
    : `down:${tx.localPath.replace(/\\/g, '/').toLowerCase()}`;
}

/** A destination is busy while a transfer is active on it or its backend call has not returned. */
export const holdsDestination = (t: SchedulableTransfer) =>
  t.inFlight === true || t.status === 'transferring' || t.status === 'paused';

export function isFinishedStatus(status: TransferStatus): boolean {
  return status === 'completed' || status === 'failed' || status === 'cancelled';
}

/**
 * Merges a backend progress event into a transfer.
 * The backend only drives the status for completion: pause/resume/cancel are user actions
 * and must not be overwritten by a late event.
 */
export function applyProgress<T extends TransferItem>(
  tx: T,
  p: { bytes_transferred: number; total_bytes: number; speed_bps: number; status: string }
): T {
  if (isFinishedStatus(tx.status)) return tx;
  const reconnecting = p.status === 'reconnecting';
  return {
    ...tx,
    // A reconnection notice carries no byte count of its own: keep the last known progress.
    bytesTransferred: reconnecting ? tx.bytesTransferred : p.bytes_transferred,
    totalBytes: reconnecting ? tx.totalBytes : p.total_bytes,
    speedBps: tx.status === 'paused' || p.status === 'paused' || reconnecting ? 0 : p.speed_bps,
    status: p.status === 'completed' ? 'completed' : tx.status,
    reconnecting,
  };
}

/** A failed transfer can be retried once its backend call has returned. */
export function canRetry(tx: Pick<TransferItem, 'status' | 'inFlight'>): boolean {
  return tx.status === 'failed' && !tx.inFlight;
}

/**
 * Puts a failed transfer back in the queue. It keeps its id: the backend resumes it from
 * the data the failed attempt left behind instead of starting over.
 */
export function prepareRetry<T extends TransferItem>(tx: T): T {
  return { ...tx, status: 'queued', error: undefined, errorDetail: undefined, speedBps: 0, reconnecting: false };
}

let transferCounter = 0;

export function generateTransferId(): string {
  transferCounter += 1;
  return `tx-${Date.now().toString(36)}-${transferCounter}`;
}
