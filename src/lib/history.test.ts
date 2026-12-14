import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  HISTORY_MAX_FAILURES,
  HistoryTracker,
  clampMaxEntries,
  entryFromGroup,
  entryFromTransfer,
  formatReport,
  isProblem,
  needsHistoryConsent,
  operationEntry,
  retryRequests,
  settledStatus,
  toStoredError,
} from './history.ts';
import type { HistoryEntry, TransferGroup, TransferItem } from '../types/index.ts';

const group = (overrides: Partial<TransferGroup> = {}): TransferGroup => ({
  id: 'g1',
  name: 'dist',
  direction: 'upload',
  profileId: 'p1',
  serverName: 'Prod',
  serverType: 'sftp',
  phase: 'ready',
  sourcePath: '/home/me/dist',
  destPath: '/srv/www/dist',
  ...overrides,
});

let counter = 0;
const file = (status: TransferItem['status'], overrides: Partial<TransferItem> = {}): TransferItem => {
  counter += 1;
  return {
    id: `t${counter}`,
    profileId: 'p1',
    serverName: 'Prod',
    serverType: 'sftp',
    fileName: `f${counter}.txt`,
    localPath: `/home/me/dist/f${counter}.txt`,
    remotePath: `/srv/www/dist/f${counter}.txt`,
    direction: 'upload',
    bytesTransferred: status === 'completed' ? 100 : 0,
    totalBytes: 100,
    speedBps: 0,
    status,
    groupId: 'g1',
    ...overrides,
  };
};

describe('settings helpers', () => {
  it('clamps the history size', () => {
    assert.equal(clampMaxEntries(0), 10);
    assert.equal(clampMaxEntries(5000), 1000);
    assert.equal(clampMaxEntries(250.4), 250);
    assert.equal(clampMaxEntries(Number.NaN), 100);
  });

  it('asks for consent only once the settings are known and unanswered', () => {
    assert.equal(needsHistoryConsent(null), false);
    assert.equal(needsHistoryConsent({ enabled: null, maxEntries: 100 }), true);
    assert.equal(needsHistoryConsent({ enabled: false, maxEntries: 100 }), false);
    assert.equal(needsHistoryConsent({ enabled: true, maxEntries: 100 }), false);
  });
});

describe('toStoredError', () => {
  it('keeps the backend code and params', () => {
    const err = { type: 'PermissionDenied', message: 'denied', code: 'fs.denied', params: { path: '/x' } };
    assert.deepEqual(toStoredError(err), err);
  });

  it('wraps other values', () => {
    assert.deepEqual(toStoredError(new Error('boom')), { type: 'Unknown', message: 'boom' });
    assert.deepEqual(toStoredError('oops', 'Transfer'), { type: 'Transfer', message: 'oops' });
  });
});

describe('settledStatus', () => {
  it('tells success, partial, failed and cancelled apart', () => {
    assert.equal(settledStatus(3, 0, false), 'success');
    assert.equal(settledStatus(2, 1, false), 'partial');
    assert.equal(settledStatus(0, 3, false), 'failed');
    assert.equal(settledStatus(2, 1, true), 'cancelled');
  });
});

describe('entryFromGroup', () => {
  it('is running while files are pending', () => {
    const e = entryFromGroup('h', group(), [file('completed'), file('transferring')], 1, 2);
    assert.equal(e.status, 'running');
    assert.equal(e.finishedAt, null);
    assert.equal(e.filesOk, 1);
    assert.equal(e.filesTotal, 2);
  });

  it('is partial with the failed files and their raw errors', () => {
    const error = { type: 'PermissionDenied', message: 'denied' };
    const failed = file('failed', { error: 'Permission refusée', errorDetail: error });
    const e = entryFromGroup('h', group(), [file('completed'), failed], 1, 2);
    assert.equal(e.status, 'partial');
    assert.equal(e.finishedAt, 2);
    assert.equal(e.source, '/home/me/dist');
    assert.equal(e.destination, '/srv/www/dist');
    assert.deepEqual(e.failures, [{ source: failed.localPath, destination: failed.remotePath, error }]);
  });

  it('caps the detailed failures', () => {
    const files = Array.from({ length: HISTORY_MAX_FAILURES + 5 }, () => file('failed'));
    const e = entryFromGroup('h', group(), files, 1, 2);
    assert.equal(e.status, 'failed');
    assert.equal(e.failures.length, HISTORY_MAX_FAILURES);
    assert.equal(e.failedOmitted, 5);
    assert.equal(e.filesFailed, HISTORY_MAX_FAILURES + 5);
  });

  it('records a scan failure as the error of the action', () => {
    const detail = { type: 'Sftp', message: 'no such dir' };
    const e = entryFromGroup('h', group({ phase: 'failed', error: 'x', errorDetail: detail }), [], 1, 2);
    assert.equal(e.status, 'failed');
    assert.deepEqual(e.error, detail);
  });

  it('waits for cancelled files that are still stopping', () => {
    const stopping = file('cancelled', { inFlight: true });
    assert.equal(entryFromGroup('h', group({ phase: 'cancelled' }), [stopping], 1, 2).status, 'running');
    const stopped = { ...stopping, inFlight: false };
    assert.equal(entryFromGroup('h', group({ phase: 'cancelled' }), [stopped], 1, 2).status, 'cancelled');
  });
});

describe('entryFromTransfer', () => {
  it('records a single failed download with its paths', () => {
    const tx = file('failed', {
      groupId: undefined,
      direction: 'download',
      errorDetail: { type: 'NotFound', message: 'gone' },
    });
    const e = entryFromTransfer('h', tx, 1, 2);
    assert.equal(e.status, 'failed');
    assert.equal(e.source, tx.remotePath);
    assert.equal(e.destination, tx.localPath);
    assert.deepEqual(e.error, { type: 'NotFound', message: 'gone' });
  });
});

describe('operationEntry', () => {
  const profile = { id: 'p1', name: 'Prod', type: 'sftp' };

  it('records a successful operation', () => {
    const e = operationEntry({ kind: 'delete', profile, source: '/srv/a' }, 5, 'id');
    assert.equal(e.status, 'success');
    assert.equal(e.filesOk, 1);
    assert.equal(e.startedAt, 5);
  });

  it('records a failed operation', () => {
    const e = operationEntry({ kind: 'rename', profile, source: '/a', destination: '/b', error: 'nope' }, 5, 'id');
    assert.equal(e.status, 'failed');
    assert.equal(e.error?.message, 'nope');
  });

  it('records a partial batch', () => {
    const failure = { source: '/a', error: { type: 'S3', message: 'x' } };
    const e = operationEntry({ kind: 'copy', profile, source: '/a', filesTotal: 3, failures: [failure] }, 5, 'id');
    assert.equal(e.status, 'partial');
    assert.equal(e.filesOk, 2);
    assert.equal(e.filesFailed, 1);
  });
});

describe('HistoryTracker', () => {
  const ids = () => {
    let n = 0;
    return () => `h${++n}`;
  };

  it('records a folder when it starts, throttles progress and records the end at once', () => {
    const tracker = new HistoryTracker(1000, ids());
    const g = group({ phase: 'scanning' });
    const a = file('queued');
    const b = file('queued');

    let out = tracker.update([], [g], 0);
    assert.equal(out.length, 1);
    assert.equal(out[0].status, 'running');

    const ready = { ...g, phase: 'ready' as const };
    out = tracker.update([a, b], [ready], 100);
    assert.equal(out.length, 0, 'count change throttled');

    out = tracker.update([{ ...a, status: 'completed' }, b], [ready], 1200);
    assert.equal(out.length, 1);
    assert.equal(out[0].filesOk, 1);
    assert.equal(out[0].id, 'h1');

    out = tracker.update([{ ...a, status: 'completed' }, { ...b, status: 'failed' }], [ready], 1300);
    assert.equal(out.length, 1, 'settling is not throttled');
    assert.equal(out[0].status, 'partial');
    assert.equal(out[0].startedAt, 0);
    assert.equal(out[0].finishedAt, 1300);
  });

  it('ignores progress that does not change the counts', () => {
    const tracker = new HistoryTracker(0, ids());
    const tx = file('transferring', { groupId: undefined });
    assert.equal(tracker.update([tx], [], 0).length, 1);
    assert.equal(tracker.update([{ ...tx, bytesTransferred: 50 }], [], 5000).length, 0);
  });

  it('reopens the same entry on retry', () => {
    const tracker = new HistoryTracker(10_000, ids());
    const tx = file('failed', { groupId: undefined });
    assert.equal(tracker.update([tx], [], 0)[0].status, 'failed');
    const retried = tracker.update([{ ...tx, status: 'queued' }], [], 10);
    assert.equal(retried.length, 1);
    assert.equal(retried[0].status, 'running');
    assert.equal(retried[0].id, 'h1');
  });

  it('forgets cleared actions', () => {
    const tracker = new HistoryTracker(0, ids());
    const tx = file('completed', { groupId: undefined });
    tracker.update([tx], [], 0);
    tracker.update([], [], 1);
    assert.equal(tracker.update([tx], [], 2)[0].id, 'h2');
  });
});

const baseEntry = (overrides: Partial<HistoryEntry> = {}): HistoryEntry => ({
  id: 'h',
  kind: 'upload',
  status: 'partial',
  startedAt: 0,
  finishedAt: 1000,
  profileId: 'p1',
  profileName: 'Prod',
  storageType: 'sftp',
  source: '/home/me/dist',
  destination: '/srv/www/dist',
  isFolder: true,
  filesTotal: 3,
  filesOk: 2,
  filesFailed: 1,
  bytes: 200,
  error: null,
  failures: [
    { source: '/home/me/dist/a.txt', destination: '/srv/www/dist/a.txt', error: { type: 'Sftp', message: 'quota' } },
  ],
  failedOmitted: 0,
  ...overrides,
});

describe('retryRequests', () => {
  it('re-sends the failed files of a folder upload', () => {
    assert.deepEqual(retryRequests(baseEntry()), [
      { direction: 'upload', localPath: '/home/me/dist/a.txt', remotePath: '/srv/www/dist/a.txt', fileName: 'a.txt' },
    ]);
  });

  it('re-sends a failed single download', () => {
    const e = baseEntry({ kind: 'download', isFolder: false, status: 'failed', source: '/srv/b.log', destination: '/tmp/b.log', failures: [] });
    assert.deepEqual(retryRequests(e), [
      { direction: 'download', localPath: '/tmp/b.log', remotePath: '/srv/b.log', fileName: 'b.log' },
    ]);
  });

  it('has nothing to retry for other actions or successes', () => {
    assert.deepEqual(retryRequests(baseEntry({ kind: 'delete' })), []);
    assert.deepEqual(retryRequests(baseEntry({ isFolder: false, status: 'success', failures: [] })), []);
  });
});

describe('report', () => {
  it('lists the failures with their error type and code', () => {
    const report = formatReport(
      baseEntry({ failures: [{ source: '/a', error: { type: 'Sftp', code: 'sftp.quota', message: 'quota' } }], failedOmitted: 4 }),
      '0.8.0'
    );
    assert.match(report, /Orbit 0\.8\.0 — upload \(folder\): partial/);
    assert.match(report, /2 ok, 1 failed, 3 total/);
    assert.match(report, /\/a: \[Sftp\/sftp\.quota\] quota/);
    assert.match(report, /and 4 more/);
  });

  it('flags partial, failed and interrupted entries as problems', () => {
    assert.equal(isProblem(baseEntry()), true);
    assert.equal(isProblem(baseEntry({ status: 'interrupted' })), true);
    assert.equal(isProblem(baseEntry({ status: 'success', filesFailed: 0 })), false);
    assert.equal(isProblem(baseEntry({ status: 'cancelled', filesFailed: 0 })), false);
    assert.equal(isProblem(baseEntry({ status: 'cancelled', filesFailed: 2 })), true);
  });
});
