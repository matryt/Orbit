/**
 * Sends the action history to the backend. Recording never gets in the way of the action
 * itself: failures are logged and dropped.
 */

import type { HistoryEntry, TransferGroup, TransferItem } from '../types';
import { HistoryTracker, OperationParams, operationEntry } from '../lib/history';
import { storageApi } from './storageApi';
import { logger } from '../lib/logger';

let recording = false;
let onRecorded: (() => void) | null = null;
const tracker = new HistoryTracker();
// One write at a time, in order: the final state of an action must land after its start.
let queue: Promise<void> = Promise.resolve();

/** Follows the user's choice; entries are not even sent while the history is off. */
export function setHistoryRecording(enabled: boolean): void {
  recording = enabled;
}

/** Called after each successful write, so an open history view can refresh. */
export function setHistoryRecordedListener(listener: (() => void) | null): void {
  onRecorded = listener;
}

function send(entry: HistoryEntry): void {
  if (!recording) return;
  queue = queue
    .then(() => storageApi.historyRecord(entry))
    .then(() => onRecorded?.())
    .catch((err) => logger.warn('Failed to record history entry:', err));
}

/** Records the transfers whose state changed since the previous call. */
export function trackTransfers(transfers: TransferItem[], groups: TransferGroup[]): void {
  // The tracker runs even while recording is off, so enabling it mid-transfer stays consistent.
  for (const entry of tracker.update(transfers, groups, Date.now())) send(entry);
}

/** Records a one-shot operation (delete, rename, copy, chmod, local edit upload). */
export function recordOperation(params: OperationParams): void {
  send(operationEntry(params, Date.now()));
}
