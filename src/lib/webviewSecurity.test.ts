import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

// Static guards on the webview code: a regression here widens what an XSS could reach.

const SRC_DIR = join(import.meta.dirname, '..');

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return sourceFiles(path);
    return /\.(ts|tsx)$/.test(name) && !/\.test\.ts$/.test(name) ? [path] : [];
  });
}

const files = sourceFiles(SRC_DIR).map((path) => ({ path, content: readFileSync(path, 'utf8') }));

describe('webview security invariants', () => {
  it('scans the source tree', () => {
    assert.ok(files.length > 20);
  });

  it('never injects raw HTML', () => {
    for (const { path, content } of files) {
      assert.doesNotMatch(content, /dangerouslySetInnerHTML|\.innerHTML\s*=|\.outerHTML\s*=|insertAdjacentHTML/, path);
    }
  });

  it('logs errors through the logger, which masks them and keeps them on disk', () => {
    for (const { path, content } of files) {
      if (path.endsWith(join('lib', 'logger.ts'))) continue;
      assert.doesNotMatch(content, /\bconsole\.(error|warn)\(/, path);
    }
  });

  it('never reads keyring secrets over IPC', () => {
    for (const { path, content } of files) {
      assert.doesNotMatch(content, /invoke[^(]*\(\s*['"]get_secret['"]/, path);
    }
  });
});
