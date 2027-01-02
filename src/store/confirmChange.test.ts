import { after, before, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type ViteDevServer } from 'vite';

type Store = typeof import('./useOrbitStore.ts').useOrbitStore;

const settle = () => new Promise((resolve) => setTimeout(resolve, 10));

describe('confirmation before changing a connection', () => {
  let vite: ViteDevServer;
  let store: Store;
  let commands: string[] = [];
  let copies: [string, string][] = [];

  before(async () => {
    const invoke = async (command: string, args: any) => {
      commands.push(command);
      if (command === 'storage_copy') {
        copies.push([args.profileId, args.srcPath]);
        // The user switches to another connection during the copy.
        store.setState({ activeProfileId: 'dev' });
      }
      if (command === 'storage_list_dir') return [];
      if (command === 'local_walk') return { is_dir: true, entries: [] };
      if (command === 'local_edit_open') return { id: 'e', profile_id: 'prod', remote_path: '/a/app.yaml', status: 'synced' };
      if (command === 'storage_upload_file') return new Promise(() => {});
      return null;
    };
    const internals = { invoke, transformCallback: () => 1, unregisterCallback: () => {} };
    (globalThis as any).window = Object.assign(new EventTarget(), { __TAURI_INTERNALS__: internals });
    vite = await createServer({ server: { middlewareMode: true, hmr: false, ws: false }, appType: 'custom', logLevel: 'error' });
    store = (await vite.ssrLoadModule('/src/store/useOrbitStore.ts')).useOrbitStore;
  });
  after(async () => {
    await vite.close();
    delete (globalThis as any).window;
  });

  beforeEach(() => {
    const profile = { type: 'sftp' as const, status: 'connected' as const, isFavorite: false };
    store.setState({
      profiles: [
        { ...profile, id: 'prod', name: 'Prod', confirmChanges: true },
        { ...profile, id: 'dev', name: 'Dev' },
      ],
      activeProfileId: 'prod',
      currentPath: '/a',
      localEdits: [],
      transfers: [],
      transferGroups: [],
      changePrompts: [],
    });
    commands = [];
    copies = [];
  });

  const upload = (name: string) => ({ direction: 'upload' as const, localPath: `/tmp/${name}`, remotePath: `/a/${name}`, fileName: name });
  const writes = () => commands.filter((c) => !['storage_list_dir', 'local_list_dir', 'history_record'].includes(c));
  const answer = async (ok: boolean) => {
    assert.equal(store.getState().changePrompts.length, 1);
    store.getState().resolveChangePrompt(store.getState().changePrompts[0].id, ok);
    await settle();
    assert.equal(store.getState().changePrompts.length, 0);
  };

  it('asks once for many files, and sends nothing before or after a refusal', async () => {
    const done = store.getState().enqueueTransfers([upload('1'), upload('2'), upload('3')]);
    await settle();
    const { action, count, destination, profileId } = store.getState().changePrompts[0];
    assert.deepEqual({ action, count, destination, profileId }, { action: 'upload', count: 3, destination: '/a', profileId: 'prod' });
    assert.deepEqual(commands, []);
    await answer(false);
    await done;
    assert.deepEqual(commands, []);
    assert.equal(store.getState().transfers.length, 0);
  });

  it('keeps the connection of the request when another one became active', async () => {
    void store.getState().enqueueTransfers([upload('1')]);
    store.setState({ activeProfileId: 'dev' });
    await answer(true);
    assert.equal(store.getState().transfers[0]?.profileId, 'prod');
  });

  it('asks before sending a folder, copying and editing', async () => {
    const { enqueueFolder, duplicateItems, openLocalEdit } = store.getState();
    const entry = { name: 'app.yaml', path: '/a/app.yaml', is_dir: false, size: 1, modified_at: '' };
    for (const run of [
      () => enqueueFolder({ direction: 'upload', sourcePath: '/tmp/d', destDir: '/a', name: 'd' }),
      () => duplicateItems('remote', [entry]),
      () => openLocalEdit('/a/app.yaml'),
    ]) {
      store.setState({ activeProfileId: 'prod' });
      commands = [];
      const done = run();
      await answer(false);
      await done;
      assert.deepEqual(commands, []);
      void run();
      await answer(true);
      assert.ok(writes().length > 0);
    }
    // Already being edited: reopening it does not ask again.
    await openLocalEdit('/a/app.yaml');
    assert.equal(store.getState().changePrompts.length, 0);
  });

  it('duplicates on the approved connection, even if another one becomes active', async () => {
    const entry = (path: string) => ({ name: path.split('/').pop()!, path, is_dir: false, size: 1, modified_at: '' });
    const done = store.getState().duplicateItems('remote', [entry('/a/1'), entry('/b/2')]);
    await answer(true);
    await done;
    assert.deepEqual(copies, [['prod', '/a/1'], ['prod', '/b/2']]);
  });

  it('asks once when the same file is opened twice', async () => {
    void store.getState().openLocalEdit('/a/app.yaml');
    void store.getState().openLocalEdit('/a/app.yaml');
    await answer(true);
    assert.equal(commands.filter((c) => c === 'local_edit_open').length, 1);
  });

  it('never asks for a download, a local copy or another connection', async () => {
    const s = store.getState();
    void s.enqueueTransfers([{ ...upload('1'), direction: 'download' }]);
    void s.enqueueTransfers([upload('2')], { profileId: 'dev' });
    await settle();
    assert.equal(store.getState().changePrompts.length, 0);
  });
});
