import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { formatLogEntry, stackFrames } from './logFormat.ts';

describe('formatLogEntry', () => {
  it('masks the parameters of backend errors but keeps the type, code and reason', () => {
    const err = {
      type: 'Auth',
      code: 'auth.password_rejected',
      message: 'wilfrid on srv refused by target: denied',
      params: { user: 'wilfrid', target: 'srv', role: 'target', detail: 'denied' },
    };
    assert.equal(
      formatLogEntry('Connection failed:', err),
      'Connection failed: Auth code=auth.password_rejected <masked> on <masked> refused by target: denied'
    );
  });

  it('masks the parameters of the causes', () => {
    const err = {
      type: 'Ssh',
      code: 'x.y',
      message: 'Check failed: wilfrid refused',
      params: { detail: 'wilfrid refused' },
      cause: { code: 'a.b', message: 'wilfrid refused', params: { user: 'wilfrid' } },
    };
    assert.equal(formatLogEntry('x', err), 'x Ssh code=x.y Check failed: <masked> refused');
  });

  it('masks the longest parameter first', () => {
    const err = { type: 'Io', message: 'no /a/bc', params: { name: 'bc', path: '/a/bc' } };
    assert.equal(formatLogEntry('x', err), 'x Io no <masked>');
  });

  it('reduces stack frames to function, file and position', () => {
    const err = new TypeError('boom');
    err.stack = [
      'TypeError: boom',
      '    at Object.render (http://localhost:1420/src/App.tsx?t=123:12:3)',
      '    at async tauri://localhost/assets/index-a1B2.js:1:200',
      'load@tauri://localhost/assets/App-x_y.js:4:5',
      '@tauri://localhost/assets/App-x_y.js:6:7',
      'secret line without a position',
    ].join('\n');
    assert.equal(
      formatLogEntry('x', err),
      'x TypeError: boom\nrender (App.tsx:12:3)\nanonymous (index-a1B2.js:1:200)\nload (App-x_y.js:4:5)\nanonymous (App-x_y.js:6:7)'
    );
  });

  it('adds the component stack', () => {
    assert.equal(
      formatLogEntry('Crash', 'boom', '\n    at Sidebar (tauri://localhost/assets/App.js:1:2)'),
      'Crash boom\nComponents:\nSidebar (App.js:1:2)'
    );
  });

  it('keeps components without a position, but no such line of an error', () => {
    const stack = '\n    at Sidebar (<anonymous>)\nSuspense@unknown:0:0\n    at App (tauri://localhost/App.js:1:2)';
    assert.equal(
      formatLogEntry('Crash', 'boom', stack),
      'Crash boom\nComponents:\nSidebar\nSuspense\nApp (App.js:1:2)'
    );
    assert.deepEqual(stackFrames(stack), ['App (App.js:1:2)']);
  });

  it('skips very long lines, which would block the interface', () => {
    const start = performance.now();
    assert.deepEqual(stackFrames(`${'a'.repeat(200_000)}\nf@app.js:1:1`), ['f (app.js:1:1)']);
    assert.ok(performance.now() - start < 1000);
  });

  it('limits the number of frames', () => {
    assert.equal(stackFrames('f@app.js:1:1\n'.repeat(100)).length, 15);
  });

  it('never throws and accepts a message alone', () => {
    assert.equal(formatLogEntry('only'), 'only');
    const hostile = {
      get type() {
        throw new Error('no');
      },
    };
    assert.match(formatLogEntry('x', hostile), /^x/);
  });

  it('shares its safe parameters with the backend', () => {
    const names = (path: string, block: RegExp) => {
      const found = block.exec(readFileSync(join(import.meta.dirname, path), 'utf8'));
      assert.ok(found, path);
      return [...found[1].matchAll(/['"](\w+)['"]/g)].map((m) => m[1]).sort();
    };
    assert.deepEqual(
      names('logFormat.ts', /SAFE_PARAMS = new Set\(\[([^\]]*)\]/),
      names('../../src-tauri/src/redact.rs', /SAFE_PARAMS: &\[&str\] = &\[([^\]]*)\]/)
    );
  });
});
