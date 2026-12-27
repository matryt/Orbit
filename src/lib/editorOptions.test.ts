import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { editorName, editorOptions } from './editorOptions.ts';

const detected = [{ name: 'Zed', path: '/Applications/Zed.app' }];

describe('editorName', () => {
  it('strips the directory and the program extension', () => {
    assert.equal(editorName('/Applications/Sublime Text.app'), 'Sublime Text');
    assert.equal(editorName('/Applications/Zed.app/'), 'Zed');
    assert.equal(editorName('C:\\Tools\\notepad++.exe'), 'notepad++');
    assert.equal(editorName('/usr/bin/kate'), 'kate');
  });
});

describe('editorOptions', () => {
  it('lists the detected editors only when the choice is one of them or the system one', () => {
    assert.deepEqual(editorOptions({ path: null, missing: false, unreadable: false, detected }), detected);
    assert.deepEqual(editorOptions({ path: detected[0].path, missing: false, unreadable: false, detected }), detected);
  });

  it('adds an editor picked manually', () => {
    assert.deepEqual(editorOptions({ path: '/opt/My.app', missing: true, unreadable: false, detected }), [
      ...detected,
      { name: 'My', path: '/opt/My.app' },
    ]);
  });
});
