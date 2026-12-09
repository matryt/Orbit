import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const ROOT = join(import.meta.dirname, '..', '..');
const RUST_SRC = join(ROOT, 'src-tauri', 'src');
const LOCALES = join(import.meta.dirname, 'locales');

type Catalog = { [key: string]: string | Catalog };

function rustFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return rustFiles(path);
    return entry.name.endsWith('.rs') ? [path] : [];
  });
}

const CODE = String.raw`[a-z][a-z0-9_]*\.[a-z][a-z0-9_]*`;
// Producers, found without looking at the catalog: `coded("x.y", …)` calls, and the
// `Variant => "x.y"` arms of `code()` helpers whose result is passed to `coded(...)`.
const CODED_LITERAL = new RegExp(String.raw`\bcoded\(\s*"(${CODE})"`, 'g');
const CODE_ARM = new RegExp(String.raw`=>\s*"(${CODE})"`, 'g');
// First argument of every `coded(...)` call that is not a string literal.
const CODED_DYNAMIC_ARG = /\bcoded\(\s*([^"\s.][^,\n]*),/g;

/** Error codes emitted by a Rust source file. */
function extractCodes(source: string): string[] {
  return [...source.matchAll(CODED_LITERAL), ...source.matchAll(CODE_ARM)].map((m) => m[1]);
}

/** `coded(...)` calls whose code is neither a literal nor a `code()` helper (thus not discoverable). */
function undiscoverableCodedCalls(source: string): string[] {
  return [...source.matchAll(CODED_DYNAMIC_ARG)]
    .map((m) => m[1].trim())
    .filter((arg) => !arg.endsWith('.code()'));
}

function hasKey(catalog: Catalog, code: string): boolean {
  let node: string | Catalog = catalog;
  for (const part of code.split('.')) {
    if (typeof node !== 'object' || !(part in node)) return false;
    node = node[part];
  }
  return typeof node === 'string';
}

function missingCodes(codes: Iterable<string>, catalog: Catalog): string[] {
  return [...new Set(codes)].filter((code) => !hasKey(catalog, code)).sort();
}

// error.rs defines `coded` itself and tests it with placeholder codes.
const sources = rustFiles(RUST_SRC)
  .filter((file) => !file.endsWith(join('src', 'error.rs')))
  .map((file) => ({ file, source: readFileSync(file, 'utf8') }));
const used = new Set(sources.flatMap(({ source }) => extractCodes(source)));

describe('backend error codes', () => {
  it('finds error codes in the Rust sources', () => {
    assert.ok(used.size > 0);
    assert.ok(used.has('proxy.connect_timeout'));
    assert.ok(used.has('auth.agent_unavailable'), 'codes returned by code() helpers are found');
  });

  it('every coded(...) call uses a literal code or a code() helper', () => {
    const offenders = sources.flatMap(({ file, source }) =>
      undiscoverableCodedCalls(source).map((arg) => `${file}: coded(${arg}, …)`)
    );
    assert.deepEqual(offenders, []);
  });

  for (const language of ['fr', 'en']) {
    it(`every code emitted by the backend has a ${language} translation`, () => {
      const catalog = JSON.parse(readFileSync(join(LOCALES, language, 'errors.json'), 'utf8'));
      assert.deepEqual(missingCodes(used, catalog), []);
    });
  }

  it('reports codes whose whole group is missing from the catalog', () => {
    const catalog = JSON.parse(readFileSync(join(LOCALES, 'fr', 'errors.json'), 'utf8'));
    delete catalog.proxy;
    assert.deepEqual(missingCodes(used, catalog), ['proxy.connect_timeout']);
  });

  it('flags dynamic codes that the scan cannot see', () => {
    assert.deepEqual(undiscoverableCodedCalls('coded(code, msg)'), ['code']);
    assert.deepEqual(undiscoverableCodedCalls('coded(failure.code(), msg)'), []);
    assert.deepEqual(undiscoverableCodedCalls('coded("a.b", msg)'), []);
  });
});
