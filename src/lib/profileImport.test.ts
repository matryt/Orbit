import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  validateSshHostString,
  validateS3EndpointUrl,
  validateSshUsername,
  isSafeProfileId,
  sanitizeImportedProfile,
  parseAndValidateProfilesJson,
} from './profileImport.ts';
import { sanitizeProfileForExport } from './profileExport.ts';
import type { ConnectionProfile } from '../types/index.ts';

const DEFAULT_NAME = 'Imported server';

describe('profileImport security & validation', () => {
  it('validates safe SSH host strings and rejects injections', () => {
    assert.equal(validateSshHostString('192.168.1.1').valid, true);
    assert.equal(validateSshHostString('bastion.corp.internal').valid, true);
    assert.equal(validateSshHostString('2001:db8::1').valid, true);

    // Injection / control characters
    assert.equal(validateSshHostString('').valid, false);
    assert.equal(validateSshHostString('evil;host').valid, false);
    assert.equal(validateSshHostString('host\nwith\nnewline').valid, false);
    assert.equal(validateSshHostString('host with space').valid, false);
    assert.equal(validateSshHostString('host[with]brackets').valid, false);
    assert.equal(validateSshHostString('host/with/slash').valid, false);
  });

  it('validates S3 endpoints against SSRF metadata targets', () => {
    assert.equal(validateS3EndpointUrl('https://s3.eu-west-1.amazonaws.com').valid, true);
    assert.equal(validateS3EndpointUrl('http://minio.local:9000').valid, true);
    assert.equal(validateS3EndpointUrl(undefined).valid, true);

    // SSRF AWS IMDSv1
    const imds = validateS3EndpointUrl('http://169.254.169.254/latest/meta-data/');
    assert.equal(imds.valid, false);
    assert.equal(imds.error?.key, 'import.validation.endpointMetadata');

    // GCP metadata
    const gcp = validateS3EndpointUrl('http://metadata.google.internal/computeMetadata/v1/');
    assert.equal(gcp.valid, false);

    // Non-HTTP protocol
    const file = validateS3EndpointUrl('file:///etc/passwd');
    assert.equal(file.valid, false);
  });

  it('rejects metadata endpoints hidden behind alternative address forms', () => {
    for (const endpoint of [
      'http://[fd00:ec2::254]/',
      'http://[::ffff:169.254.169.254]/',
      'http://2852039166/',
      'http://0xA9FEA9FE/',
      'http://169.254.170.2/v2/credentials',
      'http://METADATA.GOOGLE.INTERNAL./',
      'http://100.100.100.200/latest/meta-data/',
    ]) {
      assert.equal(validateS3EndpointUrl(endpoint).valid, false, endpoint);
    }
    for (const endpoint of ['http://127.0.0.1:9000', 'http://[::1]:9000', 'http://10.0.0.5:9000', 'https://169.254.example.com']) {
      assert.equal(validateS3EndpointUrl(endpoint).valid, true, endpoint);
    }
  });

  it('rejects host and user names that ssh would parse as options', () => {
    assert.equal(validateSshHostString('-oProxyCommand=calc').valid, false);
    assert.equal(validateSshUsername('-oProxyCommand=sh -c id').valid, false);
    assert.equal(validateSshUsername(' -l').valid, false);
    assert.equal(validateSshUsername('bob\nx').valid, false);
    assert.equal(validateSshUsername('deploy').valid, true);
    assert.equal(validateSshUsername('DOMAIN\\john doe').valid, true);
    assert.equal(validateSshUsername(undefined).valid, true);

    const { profile, warnings } = sanitizeImportedProfile(
      { id: 'p1', name: 'evil', type: 'sftp', host: 'srv.corp', username: '-oProxyCommand=calc' },
      new Set(),
      DEFAULT_NAME,
    );
    assert.equal(profile, null);
    assert.equal(warnings[0].key, 'import.warnings.profileSkipped');
    assert.equal(warnings[0].cause?.key, 'import.validation.usernameLeadingDash');

    const withBastion = sanitizeImportedProfile(
      {
        id: 'p2',
        name: 'jump',
        type: 'sftp',
        host: 'srv.corp',
        username: 'deploy',
        bastion: { enabled: true, host: 'jump.corp', username: '-oProxyCommand=calc' },
      },
      new Set(),
      DEFAULT_NAME,
    );
    assert.ok(withBastion.profile);
    assert.equal(withBastion.profile.bastion, undefined);
  });

  it('names profiles without a name with the given default', () => {
    const { profile } = sanitizeImportedProfile({ id: 'n', type: 'sftp', host: 'h' }, new Set(), DEFAULT_NAME);
    assert.equal(profile?.name, DEFAULT_NAME);
    assert.deepEqual(sanitizeImportedProfile(null, new Set(), DEFAULT_NAME).warnings, [
      { key: 'import.warnings.notAnObject' },
    ]);
    assert.equal(parseAndValidateProfilesJson('{', [], DEFAULT_NAME).warnings[0].key, 'import.warnings.jsonSyntax');
  });

  it('prevents keyring key collision by checking for colons in profile IDs', () => {
    assert.equal(isSafeProfileId('prof-12345'), true);
    assert.equal(isSafeProfileId('bastion_prod-1'), true);

    // Dangerous IDs containing colons (would collide with {id}:bastion or {id}:proxy)
    assert.equal(isSafeProfileId('prod:bastion'), false);
    assert.equal(isSafeProfileId('server:proxy'), false);
    assert.equal(isSafeProfileId(''), false);
  });

  it('sanitizes imported profile and regenerates ID if dangerous or duplicate', () => {
    const existing = new Set(['existing-id']);
    const rawWithColon = {
      id: 'prod:bastion',
      name: 'Malicious Injected ID',
      type: 'sftp',
      host: '10.0.0.1',
      port: 22,
    };

    const res = sanitizeImportedProfile(rawWithColon, existing, DEFAULT_NAME);
    assert.ok(res);
    assert.notEqual(res.profile.id, 'prod:bastion');
    assert.ok(!res.profile.id.includes(':'));
    assert.equal(res.profile.host, '10.0.0.1');

    // Duplicate ID regeneration
    const rawDuplicate = {
      id: 'existing-id',
      name: 'Duplicate ID',
      type: 'sftp',
      host: '10.0.0.2',
    };
    const resDup = sanitizeImportedProfile(rawDuplicate, existing, DEFAULT_NAME);
    assert.ok(resDup);
    assert.notEqual(resDup.profile.id, 'existing-id');
  });

  it('parses and validates JSON profiles string safely', () => {
    const jsonStr = JSON.stringify([
      {
        id: 'clean-1',
        name: 'Valid SFTP',
        type: 'sftp',
        host: 'sftp.example.com',
        port: 2222,
        username: 'app',
        authType: 'key',
        keyPath: '~/.ssh/id_ed25519',
        bastion: {
          enabled: true,
          host: 'jump.example.com',
          port: 22,
        },
      },
      {
        id: 'bad-host',
        name: 'Bad Host Name',
        type: 'sftp',
        host: 'bad\nhost',
      },
    ]);

    const existing: ConnectionProfile[] = [];
    const { profiles, warnings } = parseAndValidateProfilesJson(jsonStr, existing, DEFAULT_NAME);
    assert.equal(profiles.length, 1);
    assert.equal(profiles[0].name, 'Valid SFTP');
    assert.equal(profiles[0].bastion?.enabled, true);
    assert.equal(profiles[0].bastion?.host, 'jump.example.com');
    assert.equal(warnings.length, 1);
    assert.equal(warnings[0].key, 'import.warnings.profileSkipped');
    assert.equal(warnings[0].params?.name, 'Bad Host Name');
    assert.equal(warnings[0].cause?.key, 'import.validation.hostForbiddenChar');
  });

  it('strictly validates useSudo boolean and port ranges', () => {
    const raw = {
      id: 'prof-test-sudo',
      name: 'Test Sudo',
      type: 'sftp',
      host: '10.0.0.5',
      port: 22.5, // float -> fallback to 22
      useSudo: 'false', // string truthy -> must be false
    };

    const res = sanitizeImportedProfile(raw, new Set(), DEFAULT_NAME);
    assert.ok(res.profile);
    assert.equal(res.profile.port, 22);
    assert.equal(res.profile.useSudo, false);

    const rawTrue = {
      id: 'prof-test-sudo-true',
      name: 'Test Sudo True',
      type: 'sftp',
      host: '10.0.0.5',
      port: 65536, // out of range -> fallback to 22
      useSudo: true,
    };
    const resTrue = sanitizeImportedProfile(rawTrue, new Set(), DEFAULT_NAME);
    assert.ok(resTrue.profile);
    assert.equal(resTrue.profile.port, 22);
    assert.equal(resTrue.profile.useSudo, true);
  });

  it('remaps bastion.profileId when duplicate or unsafe IDs are regenerated in a batch', () => {
    const jsonStr = JSON.stringify([
      {
        id: 'unsafe:bastion:id',
        name: 'Jump Server',
        type: 'sftp',
        host: 'jump.corp.com',
      },
      {
        id: 'target-1',
        name: 'Target Behind Jump',
        type: 'sftp',
        host: 'internal.corp.com',
        bastion: {
          enabled: true,
          profileId: 'unsafe:bastion:id',
        },
      },
    ]);

    const { profiles } = parseAndValidateProfilesJson(jsonStr, [], DEFAULT_NAME);
    assert.equal(profiles.length, 2);
    const jump = profiles.find((p) => p.name === 'Jump Server')!;
    const target = profiles.find((p) => p.name === 'Target Behind Jump')!;

    assert.ok(!jump.id.includes(':'));
    assert.equal(target.bastion?.profileId, jump.id);
  });

  it('detects ambiguous duplicate bastion IDs and disables bastion when host is missing', () => {
    const jsonStr = JSON.stringify([
      {
        id: 'dup-jump',
        name: 'Jump 1',
        type: 'sftp',
        host: 'jump1.corp.com',
      },
      {
        id: 'dup-jump',
        name: 'Jump 2',
        type: 'sftp',
        host: 'jump2.corp.com',
      },
      {
        id: 'target',
        name: 'Target Ambiguous',
        type: 'sftp',
        host: 'internal.corp.com',
        bastion: {
          enabled: true,
          profileId: 'dup-jump',
        },
      },
    ]);

    const { profiles, warnings } = parseAndValidateProfilesJson(jsonStr, [], DEFAULT_NAME);
    assert.equal(profiles.length, 3);
    const target = profiles.find((p) => p.name === 'Target Ambiguous')!;
    assert.equal(target.bastion?.profileId, undefined);
    assert.equal(target.bastion?.enabled, false);
    assert.ok(warnings.some((w) => w.key === 'import.warnings.ambiguousBastion'));
  });

  it('round-trips the S3 all-buckets mode and only accepts a strict boolean', () => {
    const exported = sanitizeProfileForExport({
      id: 'all-s3',
      name: 'Compte complet',
      type: 's3',
      region: 'eu-west-3',
      accessKey: 'AKID',
      allBuckets: true,
      isFavorite: false,
      status: 'connected',
    });
    assert.equal(exported.allBuckets, true);
    assert.equal(exported.bucket, undefined);

    const imported = sanitizeImportedProfile({ ...exported, bucket: 'ignored' }, new Set(), DEFAULT_NAME);
    assert.ok(imported?.profile);
    assert.equal(imported.profile.allBuckets, true);
    assert.equal(imported.profile.bucket, undefined);
  });

  it('keeps the rclone crypt option of a single bucket, without its passwords', () => {
    const exported = sanitizeProfileForExport({
      id: 'crypt-s3',
      name: 'Photos',
      type: 's3',
      bucket: 'photos',
      rcloneCrypt: true,
      cryptPassword: 'secret',
      isFavorite: false,
      status: 'idle',
    } as Parameters<typeof sanitizeProfileForExport>[0]);
    assert.equal(exported.rcloneCrypt, true);
    assert.equal('cryptPassword' in exported, false);
    const rcloneCrypt = (extra: object) =>
      sanitizeImportedProfile({ ...exported, ...extra }, new Set(), DEFAULT_NAME).profile?.rcloneCrypt;
    assert.equal(rcloneCrypt({}), true);
    assert.equal(rcloneCrypt({ allBuckets: true }), undefined);
    assert.equal(rcloneCrypt({ rcloneCrypt: 'yes' }), undefined);

    const pinned = sanitizeImportedProfile(
      { id: 'one', name: 'Un bucket', type: 's3', bucket: 'media', allBuckets: 'yes' },
      new Set(),
      DEFAULT_NAME,
    );
    assert.ok(pinned?.profile);
    assert.equal(pinned.profile.allBuckets, undefined);
    assert.equal(pinned.profile.bucket, 'media');
    assert.equal(sanitizeProfileForExport(pinned.profile).allBuckets, undefined);
  });

  it('round-trips the folder and drops blank or non-string values', () => {
    const exported = sanitizeProfileForExport({
      id: 'web',
      name: 'Web',
      type: 'sftp',
      host: 'web.example',
      username: 'deploy',
      folder: '  Clients ',
      isFavorite: false,
      status: 'idle',
    });
    assert.equal(exported.folder, 'Clients');
    assert.equal(sanitizeImportedProfile(exported, new Set(), DEFAULT_NAME).profile?.folder, 'Clients');

    const s3 = sanitizeImportedProfile({ id: 's', name: 'S', type: 's3', bucket: 'b', folder: 'Stockage' }, new Set(), DEFAULT_NAME);
    assert.equal(s3.profile?.folder, 'Stockage');

    for (const folder of ['   ', 42, null]) {
      const imported = sanitizeImportedProfile({ id: 'x', name: 'X', type: 'sftp', host: 'h', username: 'u', folder }, new Set(), DEFAULT_NAME);
      assert.ok(imported.profile);
      assert.equal('folder' in imported.profile, false);
    }

    const long = sanitizeImportedProfile({ id: 'l', name: 'L', type: 'sftp', host: 'h', username: 'u', folder: 'x'.repeat(100) }, new Set(), DEFAULT_NAME);
    assert.equal(long.profile?.folder?.length, 64);
  });
});

describe('Kubernetes profiles', () => {
  it('imports and exports the Kubernetes settings', () => {
    const raw = {
      id: 'k1',
      name: 'Cluster',
      type: 'k8s',
      kubeContext: ' prod-eu ',
      namespace: 'shop',
      kubectlPath: '',
      host: 'ignored.example',
    };
    const { profile, warnings } = sanitizeImportedProfile(raw, new Set(), DEFAULT_NAME);
    assert.deepEqual(warnings, []);
    assert.equal(profile?.type, 'k8s');
    assert.equal(profile?.kubeContext, 'prod-eu');
    assert.equal(profile?.namespace, 'shop');
    assert.equal(profile?.host, undefined);

    const exported = sanitizeProfileForExport({
      ...(profile as ConnectionProfile),
      kubeconfigPath: '~/.kube/prod',
      kubectlPath: '/usr/local/bin/kubectl',
    });
    assert.deepEqual(exported, {
      id: 'k1',
      name: 'Cluster',
      type: 'k8s',
      isFavorite: true,
      kubeContext: 'prod-eu',
      namespace: 'shop',
    });
  });

  it('never imports local kubectl or kubeconfig paths', () => {
    const { profile, warnings } = sanitizeImportedProfile(
      { id: 'k3', name: 'Shared', type: 'k8s', kubeconfigPath: '/tmp/evil', kubectlPath: '/tmp/payload' },
      new Set(),
      DEFAULT_NAME
    );
    assert.equal(profile?.kubeconfigPath, undefined);
    assert.equal(profile?.kubectlPath, undefined);
    assert.deepEqual(warnings, [{ key: 'import.warnings.k8sLocalPathsIgnored', params: { name: 'Shared' } }]);
  });

  it('skips a Kubernetes profile with an invalid namespace', () => {
    const { profile, warnings } = sanitizeImportedProfile(
      { id: 'k2', name: 'Bad', type: 'k8s', namespace: '--all' },
      new Set(),
      DEFAULT_NAME
    );
    assert.equal(profile, null);
    assert.equal(warnings[0].cause?.key, 'import.validation.namespaceInvalid');
  });
});
