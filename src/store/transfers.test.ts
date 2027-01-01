import { after, before, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type ViteDevServer } from 'vite';
import type { TransferItem } from '../types/index.ts';

type Store = typeof import('./useOrbitStore.ts').useOrbitStore;
type Call = { progress: () => void; resolve: () => void };

/** Fake backend: each transfer stays unknown until `registered` holds it, as on the Rust side. */
const registered = new Set<string>();
const calls = new Map<string, Call>();
const pauses: string[] = [];
const callbacks = new Map<number, (message: unknown) => void>();

async function invoke(command: string, args: any): Promise<unknown> {
  const id = args?.transferId as string;
  if (command === 'storage_upload_file') {
    return new Promise<void>((resolve) => {
      let index = 0;
      const message = { bytes_transferred: 1, total_bytes: 100, speed_bps: 1, status: 'transferring' };
      const progress = () => callbacks.get(args.progressTx.id)!({ index: index++, message });
      calls.set(id, { progress, resolve });
    });
  }
  if (command === 'transfer_pause') {
    pauses.push(id);
    if (!registered.has(id)) throw { type: 'NotFound', code: 'transfer.not_found', message: 'Transfer not found' };
  }
  return null;
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 5));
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

describe('transfers in the store', () => {
  let vite: ViteDevServer;
  let store: Store;
  const status = (id: string) => {
    // The list is published late: any user action brings it up to date.
    store.getState().pauseTransfer('');
    return store.getState().transfers.find((t) => t.id === id)?.status;
  };

  before(async () => {
    let nextCallback = 1;
    const internals = {
      invoke,
      transformCallback: (callback: (message: unknown) => void) => {
        callbacks.set(nextCallback, callback);
        return nextCallback++;
      },
      unregisterCallback: (id: number) => callbacks.delete(id),
    };
    (globalThis as any).window = Object.assign(new EventTarget(), { __TAURI_INTERNALS__: internals });
    vite = await createServer({ server: { middlewareMode: true, hmr: false, ws: false }, appType: 'custom', logLevel: 'error' });
    store = (await vite.ssrLoadModule('/src/store/useOrbitStore.ts')).useOrbitStore;
  });
  after(async () => {
    await vite.close();
    delete (globalThis as any).window;
  });

  /** Adds transfers as they are once the source is scanned, then starts them. */
  const enqueue = (transfers: TransferItem[], transferGroups: unknown[] = []) => {
    store.setState({ transfers: [...transfers].reverse(), transferGroups: transferGroups as any });
    // An action that replaces the list makes the queue adopt this one.
    store.getState().clearCompletedTransfers();
    store.getState().processTransferQueue();
  };
  const startFolder = (...ids: string[]) => {
    enqueue(
      ids.map((id) => item(id, { groupId: 'g' })),
      [{ id: 'g', name: 'folder', direction: 'upload', phase: 'ready', paused: false }]
    );
  };
  beforeEach(() => {
    registered.clear();
    calls.clear();
    pauses.length = 0;
  });
  const finishAll = async () => {
    // A transfer that ends can start another one.
    for (let ended = -1; ended !== calls.size; ) {
      ended = calls.size;
      for (const call of calls.values()) call.resolve();
      await settle();
    }
    store.getState().clearCompletedTransfers();
    store.setState({ transferGroups: [] });
  };

  it('pauses a file that the backend had not registered yet', async () => {
    startFolder('a');
    store.getState().pauseTransferGroup('g');
    await settle();
    assert.deepEqual(pauses, ['a']);
    registered.add('a');
    calls.get('a')!.progress();
    await settle();
    assert.deepEqual(pauses, ['a', 'a']);
    assert.equal(status('a'), 'paused');
    assert.equal(store.getState().transferGroups[0].paused, true);
    await finishAll();
  });

  it('forgets that pause once the folder is resumed', async () => {
    startFolder('b');
    store.getState().pauseTransferGroup('g');
    await settle();
    store.getState().resumeTransferGroup('g');
    registered.add('b');
    calls.get('b')!.progress();
    await settle();
    assert.deepEqual(pauses, ['b']);
    assert.equal(status('b'), 'transferring');
    await finishAll();
  });

  it('forgets that pause when the folder is resumed before the backend answers', async () => {
    startFolder('c');
    store.getState().pauseTransferGroup('g');
    store.getState().resumeTransferGroup('g');
    await settle();
    registered.add('c');
    calls.get('c')!.progress();
    await settle();
    assert.deepEqual(pauses, ['c']);
    await finishAll();
  });

  it('keeps a folder paused when its file had just ended', async () => {
    store.getState().setTransferLimit(1);
    startFolder('d', 'e');
    store.getState().pauseTransferGroup('g');
    calls.get('d')!.resolve();
    await settle();
    assert.equal(status('d'), 'completed');
    assert.equal(status('e'), 'queued');
    assert.equal(store.getState().transferGroups[0].paused, true);
    store.getState().setTransferLimit(8);
    store.getState().resumeTransferGroup('g');
    await finishAll();
  });

  it('runs at most 3 transfers on a Kubernetes connection', async () => {
    store.setState({ profiles: [{ id: 'k', type: 'k8s' }, { id: 's', type: 'sftp' }] as any });
    enqueue(['k1', 'k2', 'k3', 'k4', 'k5', 's1', 's2'].map((id) => item(id, { profileId: id[0] })));
    assert.deepEqual([...calls.keys()], ['k1', 'k2', 'k3', 's1', 's2']);
    calls.get('k2')!.resolve();
    await settle();
    assert.deepEqual([...calls.keys()].slice(5), ['k4']);
    await finishAll();
  });

  it('replaces an impossible limit with the default', () => {
    for (const value of [0, -1, 11, 2.5, NaN]) {
      store.getState().setTransferLimit(value);
      assert.equal(store.getState().transferLimit, 8, String(value));
    }
  });
});
