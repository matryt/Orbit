import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { isOrphanProfile, isSharedProfile, profileActions, sessionsToDrop, editInvalidatesSession, suggestDuplicateName, computeSecretReuse } from './profileSharing.ts';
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

  it('keeps sessions elevated at runtime unless their definition really changed', () => {
    const elevated = { ...base, status: 'connected' as const, useSudo: true };
    const saved = { ...base, useSudo: false };
    assert.deepEqual(sessionsToDrop([elevated], [saved], new Set(['p1'])), []);
    // Without the elevation marker the sudo flag mismatch is a definition change.
    assert.deepEqual(sessionsToDrop([elevated], [saved]), ['p1']);
    // An elevated session is still dropped when another connection field changes.
    assert.deepEqual(sessionsToDrop([elevated], [{ ...saved, host: 'other' }], new Set(['p1'])), ['p1']);
    // Editing an elevated profile from its saved definition (sudo off) keeps the session.
    assert.equal(editInvalidatesSession(elevated, { ...saved, name: 'Renommé' }, new Set(['p1'])), false);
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
    const FR = { copyLabel: 'copie', fallbackName: 'Connexion' };
    assert.equal(suggestDuplicateName('Prod', [{ name: 'Prod' }], FR), 'Prod (copie)');
    assert.equal(
      suggestDuplicateName('Prod', [{ name: 'Prod' }, { name: 'prod (copie)' }], FR),
      'Prod (copie 2)'
    );
    assert.equal(
      suggestDuplicateName('Prod (copie)', [{ name: 'Prod' }, { name: 'Prod (copie)' }], FR),
      'Prod (copie 2)'
    );
    assert.equal(
      suggestDuplicateName('Prod (copie 2)', [
        { name: 'Prod' },
        { name: 'Prod (copie)' },
        { name: 'Prod (copie 2)' },
      ], FR),
      'Prod (copie 3)'
    );
    assert.equal(suggestDuplicateName('  ', [], FR), 'Connexion (copie)');
  });

  it('builds duplicate names from the given localized labels', () => {
    const EN = { copyLabel: 'copy', fallbackName: 'Connection' };
    assert.equal(suggestDuplicateName('Prod', [{ name: 'Prod' }], EN), 'Prod (copy)');
    assert.equal(suggestDuplicateName('Prod (copy)', [{ name: 'Prod (copy)' }], EN), 'Prod (copy 2)');
    assert.equal(suggestDuplicateName('', [], EN), 'Connection (copy)');
    // Regex metacharacters in the label are matched literally.
    assert.equal(suggestDuplicateName('A (c.p 2)', [], { copyLabel: 'c.p', fallbackName: 'X' }), 'A (c.p)');
    assert.equal(suggestDuplicateName('A (cxp 2)', [], { copyLabel: 'c.p', fallbackName: 'X' }), 'A (cxp 2) (c.p)');
  });

  it('guards secret reuse against credential or target changes when duplicating', () => {
    const s3Source: ConnectionProfile = {
      id: 's3-1',
      name: 'R2',
      type: 's3',
      endpoint: 'https://r2.example',
      bucket: 'bucket-a',
      accessKey: 'AKIA1',
      status: 'idle',
      isFavorite: false,
    };
    const s3Input = {
      source: s3Source,
      isEdit: false,
      storedMain: true,
      storedBastion: false,
      storedProxy: false,
      type: 's3' as const,
      endpoint: 'https://r2.example',
      accessKey: 'AKIA1',
      host: '',
      port: 22,
      username: '',
      authType: 'key' as const,
      keyPath: '~/.ssh/id_ed25519',
      bastionEnabled: false,
      bastionMode: 'profile' as const,
      bastionHost: '',
      bastionPort: 22,
      bastionUsername: '',
      bastionAuthType: 'key' as const,
      bastionKeyPath: '~/.ssh/id_ed25519',
      proxyEnabled: false,
      proxyType: 'socks5' as const,
      proxyHost: '',
      proxyPort: 1080,
      proxyUsername: '',
    };
    assert.deepEqual(computeSecretReuse(s3Input), { main: true, bastion: false, proxy: false });
    assert.equal(computeSecretReuse({ ...s3Input, accessKey: 'AKIA2' }).main, false);
    assert.equal(computeSecretReuse({ ...s3Input, endpoint: 'https://other.example' }).main, false);

    const sftpKeySource: ConnectionProfile = {
      id: 'ssh-1',
      name: 'Web',
      type: 'sftp',
      host: 'web1.example',
      port: 22,
      username: 'deploy',
      authType: 'key',
      keyPath: '~/.ssh/prod_key',
      bastion: { enabled: true, host: 'jump.example', port: 22, username: 'jump', authType: 'password' },
      proxy: { enabled: true, proxyType: 'socks5', host: '127.0.0.1', port: 1080, username: 'puser' },
      status: 'idle',
      isFavorite: false,
    };
    const sftpBase = {
      ...s3Input,
      source: sftpKeySource,
      storedBastion: true,
      storedProxy: true,
      type: 'sftp' as const,
      endpoint: '',
      accessKey: '',
      host: 'web2.example',
      port: 22,
      username: 'other',
      authType: 'key' as const,
      keyPath: '~/.ssh/prod_key',
      bastionEnabled: true,
      bastionMode: 'custom' as const,
      bastionHost: 'jump.example',
      bastionPort: 22,
      bastionUsername: 'jump',
      bastionAuthType: 'password' as const,
      proxyEnabled: true,
      proxyType: 'socks5' as const,
      proxyHost: '127.0.0.1',
      proxyPort: 1080,
      proxyUsername: 'puser',
    };
    // Key passphrase stays valid across host/user changes when keyPath matches; bastion & proxy match too.
    assert.deepEqual(computeSecretReuse(sftpBase), { main: true, bastion: true, proxy: true });
    assert.equal(computeSecretReuse({ ...sftpBase, keyPath: '~/.ssh/other_key' }).main, false);
    assert.equal(computeSecretReuse({ ...sftpBase, bastionHost: 'jump2.example' }).bastion, false);
    assert.equal(computeSecretReuse({ ...sftpBase, proxyUsername: 'other' }).proxy, false);

    // Password auth must not reuse a password when target host/port/username changes.
    const sftpPwdSource: ConnectionProfile = { ...sftpKeySource, authType: 'password', keyPath: undefined };
    const pwdSame = { ...sftpBase, source: sftpPwdSource, authType: 'password' as const, host: 'web1.example', username: 'deploy' };
    assert.equal(computeSecretReuse(pwdSame).main, true);
    assert.equal(computeSecretReuse({ ...pwdSame, host: 'web2.example' }).main, false);
    assert.equal(computeSecretReuse({ ...pwdSame, username: 'root' }).main, false);
    assert.equal(computeSecretReuse({ ...pwdSame, port: 2222 }).main, false);
  });
});

describe('Kubernetes profiles', () => {
  const k8s: ConnectionProfile = {
    id: 'k1',
    name: 'Cluster',
    type: 'k8s',
    namespace: 'shop',
    status: 'connected',
    isFavorite: false,
  };

  it('drops the session when the cluster settings change', () => {
    assert.deepEqual(sessionsToDrop([k8s], [{ ...k8s, status: 'idle', name: 'Renamed' }]), []);
    assert.deepEqual(sessionsToDrop([k8s], [{ ...k8s, namespace: 'other' }]), ['k1']);
    assert.deepEqual(sessionsToDrop([k8s], [{ ...k8s, kubeContext: 'staging' }]), ['k1']);
  });
});
