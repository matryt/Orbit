import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { LiveTransfers } from './liveTransfers.ts';
import { applyProgress, destinationKey, holdsDestination, isFinishedStatus } from './transferQueue.ts';
import type { TransferItem } from '../types/index.ts';

const item = (id: string, patch: Partial<TransferItem> = {}): TransferItem => ({
  id,
  fileName: id,
  remotePath: `/${id}`,
  localPath: `/tmp/${id}`,
  direction: 'upload',
  bytesTransferred: 0,
  totalBytes: 100,
  speedBps: 0,
  status: 'queued',
  ...patch,
});

const finish = (tx: TransferItem): TransferItem => ({ ...tx, status: 'completed', inFlight: false });

describe('LiveTransfers', () => {
  it('starts the next file before the end of the previous one is published', () => {
    const list = [item('c'), item('b'), item('a')];
    const live = new LiveTransfers(list);
    assert.deepEqual(live.start(1).map((t) => t.id), ['a']);
    assert.deepEqual(live.start(1), []);
    live.update('a', finish);
    assert.deepEqual(live.start(1).map((t) => t.id), ['b']);
    assert.equal(list[2].status, 'queued', 'the published list is never modified');
    assert.deepEqual(live.publish()?.map((t) => t.status), ['queued', 'transferring', 'completed']);
  });

  it('publishes every pending update once, keeping the untouched items', () => {
    const list = [item('b'), item('a', { status: 'transferring' })];
    const live = new LiveTransfers(list);
    assert.equal(live.publish(), null);
    const progress = { total_bytes: 100, speed_bps: 5, status: 'transferring' };
    live.update('a', (t) => applyProgress(t, { ...progress, bytes_transferred: 10 }));
    live.update('a', (t) => applyProgress(t, { ...progress, bytes_transferred: 60 }));
    const published = live.publish()!;
    assert.equal(published[0], list[0]);
    assert.equal(published[1].bytesTransferred, 60);
    assert.equal(live.publish(), null);
    // Adopting its own list keeps the state.
    live.sync(published);
    assert.equal(live.get('a')?.bytesTransferred, 60);
  });

  it('ignores updates of transfers cleared from the list, and updates without effect', () => {
    const live = new LiveTransfers([item('a', { status: 'cancelled' })]);
    assert.equal(live.update('gone', finish), false);
    assert.equal(
      live.update('a', (t) => applyProgress(t, { bytes_transferred: 1, total_bytes: 2, speed_bps: 0, status: 'x' })),
      false
    );
    assert.equal(live.publish(), null);
  });

  it('starts nothing more after the limit was lowered, until enough transfers ended', () => {
    const live = new LiveTransfers(['e', 'd', 'c', 'b', 'a'].map((id) => item(id)));
    assert.equal(live.start(3).length, 3);
    assert.deepEqual(live.start(2), []);
    live.update('a', finish);
    assert.deepEqual(live.start(2), []);
    live.update('b', finish);
    assert.deepEqual(live.start(2).map((t) => t.id), ['d']);
  });

  it('keeps the slot of a cancelled transfer until the backend has stopped it', () => {
    const live = new LiveTransfers([item('c'), item('b'), item('a')]);
    live.start(2);
    live.update('a', (t) => ({ ...t, status: 'cancelled' }));
    assert.deepEqual(live.start(2), []);
    live.update('a', (t) => ({ ...t, inFlight: false }));
    assert.deepEqual(live.start(2).map((t) => t.id), ['c']);
  });

  it('applies the lower limit of a connection without holding back the others', () => {
    const ids = ['s2', 's1', 'k4', 'k3', 'k2', 'k1'];
    const live = new LiveTransfers(ids.map((id) => item(id, { profileId: id[0] })));
    const limit = (profileId: string) => (profileId === 'k' ? 2 : Infinity);
    assert.deepEqual(live.start(8, undefined, limit).map((t) => t.id), ['k1', 'k2', 's1', 's2']);
    live.update('s1', finish);
    assert.deepEqual(live.start(8, undefined, limit), []);
    live.update('k1', finish);
    assert.deepEqual(live.start(8, undefined, limit).map((t) => t.id), ['k3']);
  });

  it('is idle only once the backend calls have returned', () => {
    const live = new LiveTransfers([item('a')]);
    live.start(1);
    live.update('a', (t) => ({ ...t, status: 'cancelled' }));
    assert.equal(live.isIdle, false);
    live.update('a', (t) => ({ ...t, inFlight: false }));
    assert.equal(live.isIdle, true);
  });

  it('matches a full scan of the list after any sequence of updates', () => {
    let seed = 7;
    const random = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
    const groups = [undefined, 'g1', 'g2'];
    let list = Array.from({ length: 60 }, (_, i) =>
      // Few destinations, so that transfers often wait for one another.
      item(`t${i}`, { groupId: groups[random(3)], remotePath: `/f${random(25)}` })
    );
    const live = new LiveTransfers(list);
    let model = list;
    const set = (id: string, patch: Partial<TransferItem>) => {
      model = model.map((t) => (t.id === id ? { ...t, ...patch } : t));
    };
    let started = 0;
    for (let step = 0; step < 2000; step++) {
      const paused = random(4) === 0 ? new Set(['g1']) : undefined;
      // Reference: what the list alone allows to start.
      const expected: string[] = [];
      const busy = new Set(model.filter(holdsDestination).map(destinationKey));
      let free = 3 - model.filter(holdsDestination).length;
      for (const tx of [...model].reverse()) {
        if (free <= 0) break;
        if (tx.status !== 'queued' || (tx.groupId && paused?.has(tx.groupId)) || busy.has(destinationKey(tx))) continue;
        busy.add(destinationKey(tx));
        expected.push(tx.id);
        free--;
      }
      assert.deepEqual(live.start(3, paused).map((t) => t.id), expected);
      for (const id of expected) set(id, { status: 'transferring', inFlight: true });
      started += expected.length;

      const active = model.filter((t) => t.inFlight);
      if (active.length > 0) {
        const { id } = active[random(active.length)];
        const patches: Partial<TransferItem>[] = [
          { status: 'completed', inFlight: false },
          { status: 'failed', inFlight: false },
          { status: 'paused' },
          { status: 'transferring' },
          { status: 'cancelled' },
        ];
        const patch = patches[random(patches.length)];
        live.update(id, (t) => ({ ...t, ...patch }));
        set(id, patch);
      }
      if (random(10) === 0) {
        list = live.publish() ?? list;
        assert.deepEqual(list, model);
      }
      if (random(15) === 0) {
        // User action on the published list: retry everything that ended.
        list = (live.publish() ?? list).map((t) =>
          isFinishedStatus(t.status) && !t.inFlight ? { ...t, status: 'queued' as const } : t
        );
        model = list;
        live.sync(list);
      }
      for (const group of ['g1', 'g2']) {
        const files = model.filter((t) => t.groupId === group);
        assert.deepEqual(live.folderCounts(group), {
          unfinished: files.filter((t) => !isFinishedStatus(t.status)).length,
          completed: files.filter((t) => t.status === 'completed').length,
        });
      }
    }
    assert.ok(started > 200, `only ${started} transfers started`);
  });
});

it('no component subscribes to the whole store', () => {
  const src = join(import.meta.dirname, '..');
  const offenders = readdirSync(src, { recursive: true, encoding: 'utf8' }).filter(
    (file) => file.endsWith('.tsx') && /useOrbitStore\(\s*\)/.test(readFileSync(join(src, file), 'utf8'))
  );
  assert.deepEqual(offenders, [], 'Use useOrbitFields(...) or a selector: transfers update the store continuously');
});
