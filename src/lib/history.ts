/**
 * Action history: builds the entries recorded by the backend (`history.rs`).
 *
 * Kept free of store, Tauri and i18next imports so it can be unit-tested with node:test; the
 * wiring lives in `src/services/historyRecorder.ts`.
 */

import type {
  HistoryActionKind,
  HistoryActionStatus,
  HistoryEntry,
  HistoryFileFailure,
  HistorySettings,
  StoredError,
  TransferGroup,
  TransferItem,
} from '../types';
import { isBackendError, rawErrorMessage } from './backendError.ts';
import { isGroupSettled, summarizeGroup } from './transferGroups.ts';
import { isFinishedStatus } from './transferQueue.ts';

export const HISTORY_MIN_ENTRIES = 10;
export const HISTORY_MAX_ENTRIES = 1000;
export const HISTORY_DEFAULT_ENTRIES = 100;
/** Same cap as the backend; failures beyond it are only counted. */
export const HISTORY_MAX_FAILURES = 200;
/** Minimum delay between two records of a running action (settling is recorded at once). */
export const HISTORY_PROGRESS_THROTTLE_MS = 2000;

export function clampMaxEntries(value: number): number {
  if (!Number.isFinite(value)) return HISTORY_DEFAULT_ENTRIES;
  return Math.min(HISTORY_MAX_ENTRIES, Math.max(HISTORY_MIN_ENTRIES, Math.round(value)));
}

/** The consent prompt shows once the settings are known and the user has not answered yet. */
export function needsHistoryConsent(settings: HistorySettings | null): boolean {
  return settings !== null && settings.enabled === null;
}

export function generateHistoryId(): string {
  const random = globalThis.crypto?.randomUUID?.();
  return random ?? `h-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

/** Any thrown value as a stored error, keeping the backend code so it is translated later. */
export function toStoredError(err: unknown, fallbackType = 'Unknown'): StoredError {
  if (isBackendError(err)) {
    const stored: StoredError = { type: err.type, message: err.message };
    if (err.code) stored.code = err.code;
    if (err.params && Object.keys(err.params).length > 0) stored.params = { ...err.params };
    return stored;
  }
  return { type: fallbackType, message: rawErrorMessage(err) };
}

function transferFailure(tx: TransferItem): HistoryFileFailure {
  const upload = tx.direction === 'upload';
  return {
    source: upload ? tx.localPath : tx.remotePath,
    destination: upload ? tx.remotePath : tx.localPath,
    error: tx.errorDetail ?? { type: 'Transfer', message: tx.error ?? '' },
  };
}

function capFailures(failures: HistoryFileFailure[]): { failures: HistoryFileFailure[]; failedOmitted: number } {
  return {
    failures: failures.slice(0, HISTORY_MAX_FAILURES),
    failedOmitted: Math.max(0, failures.length - HISTORY_MAX_FAILURES),
  };
}

/** Outcome of a set of files once nothing is left to run. */
export function settledStatus(filesOk: number, filesFailed: number, cancelled: boolean): HistoryActionStatus {
  if (cancelled) return 'cancelled';
  if (filesFailed === 0) return 'success';
  return filesOk > 0 ? 'partial' : 'failed';
}

/** Entry of a folder transfer; `finishedAt` is set once the group is settled. */
export function entryFromGroup(
  id: string,
  group: TransferGroup,
  children: TransferItem[],
  startedAt: number,
  now: number
): HistoryEntry {
  const summary = summarizeGroup(group, children);
  const settled = isGroupSettled(group, children);
  const failed = children.filter((c) => c.status === 'failed');
  let status: HistoryActionStatus = 'running';
  if (settled) {
    if (group.phase === 'failed') status = 'failed';
    else status = settledStatus(summary.filesDone, summary.filesFailed, summary.status === 'cancelled');
  }
  const groupError =
    group.phase === 'failed' ? (group.errorDetail ?? { type: 'Transfer', message: group.error ?? '' }) : null;

  return {
    id,
    kind: group.direction,
    status,
    startedAt,
    finishedAt: settled ? now : null,
    profileId: group.profileId,
    profileName: group.serverName ?? null,
    storageType: group.serverType ?? null,
    source: group.sourcePath ?? group.name,
    destination: group.destPath ?? null,
    isFolder: true,
    filesTotal: summary.filesTotal,
    filesOk: summary.filesDone,
    filesFailed: summary.filesFailed,
    bytes: summary.bytesTransferred,
    error: groupError,
    ...capFailures(failed.map(transferFailure)),
  };
}

/** Entry of a single-file transfer (not part of a folder). */
export function entryFromTransfer(id: string, tx: TransferItem, startedAt: number, now: number): HistoryEntry {
  const settled = isFinishedStatus(tx.status) && !tx.inFlight;
  const upload = tx.direction === 'upload';
  let status: HistoryActionStatus = 'running';
  if (settled) {
    status = tx.status === 'completed' ? 'success' : tx.status === 'failed' ? 'failed' : 'cancelled';
  }
  const ok = tx.status === 'completed';
  return {
    id,
    kind: tx.direction,
    status,
    startedAt,
    finishedAt: settled ? now : null,
    profileId: tx.profileId ?? null,
    profileName: tx.serverName ?? null,
    storageType: tx.serverType ?? null,
    source: upload ? tx.localPath : tx.remotePath,
    destination: upload ? tx.remotePath : tx.localPath,
    isFolder: false,
    filesTotal: 1,
    filesOk: ok ? 1 : 0,
    filesFailed: tx.status === 'failed' ? 1 : 0,
    bytes: ok ? Math.max(tx.bytesTransferred, tx.totalBytes) : tx.bytesTransferred,
    error: tx.status === 'failed' ? transferFailure(tx).error : null,
    failures: [],
    failedOmitted: 0,
  };
}

export interface OperationParams {
  kind: HistoryActionKind;
  profile: { id: string; name?: string; type?: string } | null | undefined;
  source: string;
  destination?: string | null;
  isFolder?: boolean;
  /** Number of items the operation covered (1 by default). */
  filesTotal?: number;
  /** Error of the operation as a whole. */
  error?: unknown;
  /** Items that failed while the others succeeded. */
  failures?: HistoryFileFailure[];
}

/** Entry of a one-shot operation (delete, rename, copy, chmod, local edit upload). */
export function operationEntry(params: OperationParams, now: number, id = generateHistoryId()): HistoryEntry {
  const failures = params.failures ?? [];
  const filesTotal = params.filesTotal ?? 1;
  const hasError = params.error !== undefined;
  const filesFailed = hasError ? filesTotal : failures.length;
  const filesOk = filesTotal - filesFailed;
  return {
    id,
    kind: params.kind,
    status: hasError ? 'failed' : settledStatus(filesOk, filesFailed, false),
    startedAt: now,
    finishedAt: now,
    profileId: params.profile?.id ?? null,
    profileName: params.profile?.name ?? null,
    storageType: params.profile?.type ?? null,
    source: params.source,
    destination: params.destination ?? null,
    isFolder: params.isFolder ?? false,
    filesTotal,
    filesOk,
    filesFailed,
    bytes: 0,
    error: hasError ? toStoredError(params.error) : null,
    ...capFailures(failures),
  };
}

interface Tracked {
  entryId: string;
  startedAt: number;
  signature: string;
  settled: boolean;
  lastSentAt: number;
}

function signature(entry: HistoryEntry): string {
  return `${entry.status}|${entry.filesTotal}|${entry.filesOk}|${entry.filesFailed}`;
}

/**
 * Follows the transfers of the store and tells which entries to record: once when an action
 * appears, on each change of its file counts (throttled while it runs), and as soon as it
 * settles. A retried action is the same entry, reopened.
 */
export class HistoryTracker {
  private tracked = new Map<string, Tracked>();
  private readonly throttleMs: number;
  private readonly newId: () => string;

  constructor(throttleMs = HISTORY_PROGRESS_THROTTLE_MS, newId: () => string = generateHistoryId) {
    this.throttleMs = throttleMs;
    this.newId = newId;
  }

  update(transfers: TransferItem[], groups: TransferGroup[], now: number): HistoryEntry[] {
    const out: HistoryEntry[] = [];
    const seen = new Set<string>();

    const childrenByGroup = new Map<string, TransferItem[]>();
    for (const t of transfers) {
      if (!t.groupId) continue;
      const list = childrenByGroup.get(t.groupId);
      if (list) list.push(t);
      else childrenByGroup.set(t.groupId, [t]);
    }

    for (const group of groups) {
      const key = `g:${group.id}`;
      seen.add(key);
      const children = childrenByGroup.get(group.id) ?? [];
      this.consider(key, now, out, (id, startedAt) => entryFromGroup(id, group, children, startedAt, now));
    }
    for (const tx of transfers) {
      if (tx.groupId) continue;
      const key = `t:${tx.id}`;
      seen.add(key);
      this.consider(key, now, out, (id, startedAt) => entryFromTransfer(id, tx, startedAt, now));
    }

    // Cleared from the drawer: its entry is final.
    for (const key of [...this.tracked.keys()]) {
      if (!seen.has(key)) this.tracked.delete(key);
    }
    return out;
  }

  private consider(
    key: string,
    now: number,
    out: HistoryEntry[],
    build: (id: string, startedAt: number) => HistoryEntry
  ): void {
    const known = this.tracked.get(key);
    const entry = build(known?.entryId ?? this.newId(), known?.startedAt ?? now);
    const sig = signature(entry);
    const settled = entry.status !== 'running';

    if (known) {
      if (sig === known.signature) return;
      // Progress of a running action is throttled; starting, settling and reopening are not.
      if (!settled && !known.settled && now - known.lastSentAt < this.throttleMs) return;
    }
    this.tracked.set(key, {
      entryId: entry.id,
      startedAt: entry.startedAt,
      signature: sig,
      settled,
      lastSentAt: now,
    });
    out.push(entry);
  }
}

/** Entries to show with the "problems only" filter; a cancelled action keeps its failed files visible. */
export function isProblem(entry: HistoryEntry): boolean {
  return (
    entry.status === 'partial' || entry.status === 'failed' || entry.status === 'interrupted' || entry.filesFailed > 0
  );
}

/** Retry from the history: only failed files of a transfer, with both paths known. */
export function retryableFailures(entry: HistoryEntry): HistoryFileFailure[] {
  if (entry.kind !== 'upload' && entry.kind !== 'download') return [];
  if (!entry.isFolder) {
    if (entry.status !== 'failed' && entry.status !== 'interrupted') return [];
    if (!entry.destination) return [];
    return [{ source: entry.source, destination: entry.destination, error: entry.error ?? { type: 'Transfer', message: '' } }];
  }
  return entry.failures.filter((f) => !!f.destination);
}

function baseName(path: string): string {
  return path.replace(/[/\\]+$/, '').split(/[/\\]/).pop() || path;
}

export interface RetryRequest {
  direction: 'upload' | 'download';
  localPath: string;
  remotePath: string;
  fileName: string;
}

export function retryRequests(entry: HistoryEntry): RetryRequest[] {
  if (entry.kind !== 'upload' && entry.kind !== 'download') return [];
  const direction = entry.kind;
  return retryableFailures(entry).map((f) => {
    const destination = f.destination as string;
    const localPath = direction === 'upload' ? f.source : destination;
    const remotePath = direction === 'upload' ? destination : f.source;
    return { direction, localPath, remotePath, fileName: baseName(remotePath) };
  });
}

function formatError(error: StoredError): string {
  const tag = error.code ? `${error.type}/${error.code}` : error.type;
  return `[${tag}] ${error.message}`;
}

/** Plain-text report of one entry, in English, to paste into a bug report. */
export function formatReport(entry: HistoryEntry, appVersion: string): string {
  const lines = [
    `Orbit ${appVersion} — ${entry.kind}${entry.isFolder ? ' (folder)' : ''}: ${entry.status}`,
    `Started:     ${new Date(entry.startedAt).toISOString()}`,
    `Finished:    ${entry.finishedAt ? new Date(entry.finishedAt).toISOString() : '—'}`,
    `Profile:     ${entry.profileName ?? '—'}${entry.storageType ? ` (${entry.storageType})` : ''}`,
    `Source:      ${entry.source}`,
  ];
  if (entry.destination) lines.push(`Destination: ${entry.destination}`);
  if (entry.filesTotal > 1 || entry.isFolder) {
    lines.push(`Files:       ${entry.filesOk} ok, ${entry.filesFailed} failed, ${entry.filesTotal} total`);
  }
  if (entry.bytes > 0) lines.push(`Bytes:       ${entry.bytes}`);
  if (entry.error) lines.push(`Error:       ${formatError(entry.error)}`);
  if (entry.failures.length > 0) {
    lines.push('Failed files:');
    for (const f of entry.failures) lines.push(`  - ${f.source}: ${formatError(f.error)}`);
    if (entry.failedOmitted > 0) lines.push(`  … and ${entry.failedOmitted} more`);
  }
  return lines.join('\n');
}
