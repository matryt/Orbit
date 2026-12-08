import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const ROOT = join(import.meta.dirname, '..', '..');
const RUST_SRC = join(ROOT, 'src-tauri', 'src');
const ERRORS = JSON.parse(readFileSync(join(import.meta.dirname, 'locales', 'fr', 'errors.json'), 'utf8'));

function rustFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return rustFiles(path);
    return entry.name.endsWith('.rs') ? [path] : [];
  });
}

function hasKey(code: string): boolean {
  let node: unknown = ERRORS;
  for (const part of code.split('.')) {
    if (typeof node !== 'object' || node === null || !(part in node)) return false;
    node = (node as Record<string, unknown>)[part];
  }
  return typeof node === 'string';
}

// Any string literal `"<namespace>.<name>"` whose namespace is an errors.json group is treated as
// an error code (passed to `coded(...)` or returned by a `code()` helper).
const namespaces = Object.keys(ERRORS).join('|');
const CODE_LITERAL = new RegExp(`"((?:${namespaces})\\.[a-z0-9_]+)"`, 'g');

describe('backend error codes', () => {
  const used = new Set<string>();
  for (const file of rustFiles(RUST_SRC)) {
    for (const match of readFileSync(file, 'utf8').matchAll(CODE_LITERAL)) used.add(match[1]);
  }

  it('finds error codes in the Rust sources', () => {
    assert.ok(used.size > 0);
  });

  it('every code emitted by the backend has a translation', () => {
    const missing = [...used].filter((code) => !hasKey(code)).sort();
    assert.deepEqual(missing, []);
  });
});
