import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { labelFields, profileLabel } from './profileLabel.ts';
import { sanitizeProfileForExport } from './profileExport.ts';
import { sanitizeImportedProfile } from './profileImport.ts';

describe('profile label', () => {
  it('trims and caps the text, and falls back to gray', () => {
    assert.deepEqual(profileLabel({ label: '  prod ', labelColor: 'red' }), { text: 'prod', color: 'red' });
    assert.deepEqual(profileLabel({ label: 'prod', labelColor: 'url(x)' }), { text: 'prod', color: 'gray' });
    assert.equal(profileLabel({ label: 'a'.repeat(40) })?.text.length, 16);
    assert.equal(profileLabel({ label: '  ', labelColor: 'red' }), undefined);
    assert.equal(profileLabel({ label: 3 }), undefined);
    assert.equal(profileLabel(undefined), undefined);
  });

  it('leaves unset or invalid fields out', () => {
    assert.deepEqual(labelFields({ label: '', labelColor: 'red', confirmChanges: 'yes' }), {});
    assert.deepEqual(labelFields({ confirmChanges: true }), { confirmChanges: true });
  });

  it('survives an export and an import, for every type of connection', () => {
    const fields = { label: 'prod', labelColor: 'red', confirmChanges: true };
    for (const profile of [
      { type: 'sftp', host: 'web.example.com', username: 'deploy' },
      { type: 's3', endpoint: 'https://s3.example.com', bucket: 'b' },
      { type: 'k8s' },
    ] as const) {
      const exported = sanitizeProfileForExport({ id: 'p', name: 'P', status: 'idle', isFavorite: false, ...profile, ...fields });
      const imported = sanitizeImportedProfile(JSON.parse(JSON.stringify(exported)), new Set(), 'Server').profile;
      assert.deepEqual(
        { label: imported?.label, labelColor: imported?.labelColor, confirmChanges: imported?.confirmChanges },
        fields,
        profile.type
      );
    }
  });
});
