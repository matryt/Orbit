import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  COLLAPSED_FOLDERS_STORAGE_KEY,
  MAX_FOLDER_NAME_LENGTH,
  groupProfilesByFolder,
  listFolders,
  loadCollapsedFolders,
  normalizeFolderName,
  profilesInFolder,
  resolveFolderName,
  saveCollapsedFolders,
  truncateFolderName,
  validateFolderName,
} from './profileFolders.ts';

const p = (id: string, folder?: string) => ({ id, folder });

function memoryStorage(initial: Record<string, string> = {}) {
  const data = new Map(Object.entries(initial));
  return {
    getItem: (k: string) => data.get(k) ?? null,
    setItem: (k: string, v: string) => void data.set(k, v),
    data,
  };
}

describe('profileFolders', () => {
  it('normalizes blank names to "no folder"', () => {
    assert.equal(normalizeFolderName('  Prod  '), 'Prod');
    assert.equal(normalizeFolderName('   '), undefined);
    assert.equal(normalizeFolderName(undefined), undefined);
    assert.equal(normalizeFolderName(null), undefined);
  });

  it('truncates folder names without splitting a surrogate pair', () => {
    assert.equal(truncateFolderName('a'.repeat(80)), 'a'.repeat(MAX_FOLDER_NAME_LENGTH));
    // The emoji spans units 63 and 64: it is dropped whole instead of leaving a lone surrogate.
    assert.equal(truncateFolderName(`${'a'.repeat(63)}😀`), 'a'.repeat(63));
    assert.equal(truncateFolderName(`${'a'.repeat(62)}😀`), `${'a'.repeat(62)}😀`);
    assert.equal(truncateFolderName(`${'a'.repeat(63)} b`), 'a'.repeat(63));
  });

  it('validates the folder name length', () => {
    assert.equal(validateFolderName(''), null);
    assert.equal(validateFolderName('x'.repeat(MAX_FOLDER_NAME_LENGTH)), null);
    assert.deepEqual(validateFolderName('x'.repeat(MAX_FOLDER_NAME_LENGTH + 1)), {
      key: 'folders.nameTooLong',
      params: { max: MAX_FOLDER_NAME_LENGTH },
    });
  });

  it('lists folders once, case-insensitively and sorted', () => {
    const profiles = [p('a', 'prod'), p('b', 'Clients'), p('c', 'Prod '), p('d'), p('e', 'client 10'), p('f', 'client 9')];
    assert.deepEqual(listFolders(profiles), ['client 9', 'client 10', 'Clients', 'prod']);
  });

  it('reuses the spelling of an existing folder', () => {
    assert.equal(resolveFolderName(' PROD ', ['Prod', 'Dev']), 'Prod');
    assert.equal(resolveFolderName('Staging', ['Prod']), 'Staging');
    assert.equal(resolveFolderName('  ', ['Prod']), undefined);
  });

  it('groups profiles by folder and keeps their order', () => {
    const profiles = [p('1', 'B'), p('2'), p('3', 'a'), p('4', 'b'), p('5', ' ')];
    const grouped = groupProfilesByFolder(profiles);
    assert.deepEqual(
      grouped.folders.map((f) => [f.name, f.profiles.map((x) => x.id)]),
      [['a', ['3']], ['B', ['1', '4']]]
    );
    assert.deepEqual(grouped.ungrouped.map((x) => x.id), ['2', '5']);
  });

  it('finds the profiles of a folder', () => {
    const profiles = [p('1', 'Prod'), p('2', 'prod'), p('3', 'Dev'), p('4')];
    assert.deepEqual(profilesInFolder(profiles, 'PROD').map((x) => x.id), ['1', '2']);
  });

  it('persists collapsed folders and tolerates corrupt storage', () => {
    const storage = memoryStorage();
    saveCollapsedFolders(new Set(['prod', 'dev']), storage);
    assert.equal(storage.data.get(COLLAPSED_FOLDERS_STORAGE_KEY), '["dev","prod"]');
    assert.deepEqual([...loadCollapsedFolders(storage)].sort(), ['dev', 'prod']);

    assert.equal(loadCollapsedFolders(memoryStorage({ [COLLAPSED_FOLDERS_STORAGE_KEY]: '{oops' })).size, 0);
    assert.deepEqual([...loadCollapsedFolders(memoryStorage({ [COLLAPSED_FOLDERS_STORAGE_KEY]: '["a",3]' }))], ['a']);
    assert.equal(loadCollapsedFolders(null).size, 0);
  });
});
