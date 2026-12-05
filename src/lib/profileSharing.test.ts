import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { isOrphanProfile, isSharedProfile, profileActions, sessionsToDrop, editInvalidatesSession, suggestDuplicateName } from './profileSharing.ts';
import type { ConnectionProfile } from '../types/index.ts';

const base: ConnectionProfile = {
  id: 'p1',
  name: 'Prod',
  type: 'sftp',
  host: 'prod.example',
  status: 'idle',
  isFavorite: false,
};

describe('profileSharing', () => {
  it('treats profiles without source as local', () => {
    assert.equal(isSharedProfile(base), false);
    assert.equal(isOrphanProfile(base), false);
    assert.deepEqual(profileActions(base), { canConnect: true, canEdit: true, canDuplicate: true, canDelete: true, canReset: false });
  });

  it('shared profiles can be customised and duplicated but not deleted', () => {
    const shared = { ...base, sharedSource: '/repo/orbit.json' };
    assert.equal(isSharedProfile(shared), true);
    assert.deepEqual(profileActions(shared), { canConnect: true, canEdit: true, canDuplicate: true, canDelete: false, canReset: false });
    assert.equal(profileActions({ ...shared, overriddenFields: ['keyPath'] }).canReset, true);
  });

  it('orphans are blocked: only deletion is allowed', () => {
    const orphan = { ...base, sharedSource: '/repo/orbit.json', orphan: true };
    assert.equal(isSharedProfile(orphan), false);
    assert.equal(isOrphanProfile(orphan), true);
    assert.deepEqual(profileActions(orphan), { canConnect: false, canEdit: false, canDuplicate: false, canDelete: true, canReset: false });
  });

  it('drops sessions whose profile was removed, orphaned or redefined', () => {
    const connected = (id: string, extra: Partial<ConnectionProfile> = {}): ConnectionProfile =>
      ({ ...base, id, status: 'connected', ...extra });
    const previous = [
      connected('same'),
      connected('renamed'),
      connected('moved'),
      connected('gone'),
      connected('orphaned'),
      { ...base, id: 'idle', host: 'old' },
    ];
    // Refreshed definitions come from the backend without status.
    const next = [
      { ...base, id: 'same' },
      { ...base, id: 'renamed', name: 'Nouveau nom', overriddenFields: ['name'] },
      { ...base, id: 'moved', host: 'other.example' },
      { ...base, id: 'orphaned', orphan: true },
      { ...base, id: 'idle', host: 'new' },
    ];
    assert.deepEqual(sessionsToDrop(previous, next), ['moved', 'gone', 'orphaned']);
  });

  it('detects an edit that invalidates a connected session', () => {
    const previous: ConnectionProfile = { ...base, status: 'connected', keyPath: '~/.ssh/a' };
    // The form spreads the previous profile, so the edited copy still says "connected".
    assert.equal(editInvalidatesSession(previous, { ...previous, keyPath: '~/.ssh/b' }), true);
    assert.equal(editInvalidatesSession(previous, { ...previous, name: 'Renommé' }), false);
    assert.equal(editInvalidatesSession({ ...previous, status: 'idle' }, { ...previous, keyPath: '~/.ssh/b' }), false);
    assert.equal(editInvalidatesSession(undefined, previous), false);
  });

  it('suggests non-colliding copy names when duplicating profiles', () => {
    assert.equal(suggestDuplicateName('Prod', [{ name: 'Prod' }]), 'Prod (copie)');
    assert.equal(
      suggestDuplicateName('Prod', [{ name: 'Prod' }, { name: 'prod (copie)' }]),
      'Prod (copie 2)'
    );
    assert.equal(
      suggestDuplicateName('Prod (copie)', [{ name: 'Prod' }, { name: 'Prod (copie)' }]),
      'Prod (copie 2)'
    );
    assert.equal(
      suggestDuplicateName('Prod (copie 2)', [
        { name: 'Prod' },
        { name: 'Prod (copie)' },
        { name: 'Prod (copie 2)' },
      ]),
      'Prod (copie 3)'
    );
  });
});
