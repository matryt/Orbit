import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { CODE, codesReturnedBy, missingCodes, rustSources } from './rustCodes.test-util.ts';

const LOCALES = join(import.meta.dirname, 'locales');

// Producers, found without looking at the catalog: `coded("x.y", …)` calls, and the codes
// returned by `code()` helpers whose result is passed to `coded(...)`.
const CODED_LITERAL = new RegExp(String.raw`\bcoded\(\s*"(${CODE})"`, 'g');
// First argument of every `coded(...)` call that is not a string literal.
const CODED_DYNAMIC_ARG = /\bcoded\(\s*([^"\s.][^,\n]*),/g;

/** Error codes emitted by a Rust source file. */
function extractCodes(source: string): string[] {
  return [
    ...[...source.matchAll(CODED_LITERAL)].map((m) => m[1]),
    ...codesReturnedBy(source, ['code']),
  ];
}

/** `coded(...)` calls whose code is neither a literal nor a `code()` helper (thus not discoverable). */
function undiscoverableCodedCalls(source: string): string[] {
  return [...source.matchAll(CODED_DYNAMIC_ARG)]
    .map((m) => m[1].trim())
    .filter((arg) => !arg.endsWith('.code()'));
}

// error.rs defines `coded` itself and tests it with placeholder codes; connection_log.rs tests
// error lines with one.
const sources = rustSources(['error.rs', 'connection_log.rs']);
const used = new Set(sources.flatMap(({ source }) => extractCodes(source)));

describe('backend error codes', () => {
  it('finds error codes in the Rust sources', () => {
    assert.ok(used.size > 0);
    assert.ok(used.has('proxy.connect_timeout'));
    assert.ok(used.has('auth.agent_unavailable'), 'codes returned by code() helpers are found');
    assert.ok(!used.has('agent.hint_no_agent'), 'log codes of other helpers are not error codes');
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
    assert.ok(missingCodes(used, catalog).includes('proxy.connect_timeout'));
  });

  it('flags dynamic codes that the scan cannot see', () => {
    assert.deepEqual(undiscoverableCodedCalls('coded(code, msg)'), ['code']);
    assert.deepEqual(undiscoverableCodedCalls('coded(failure.code(), msg)'), []);
    assert.deepEqual(undiscoverableCodedCalls('coded("a.b", msg)'), []);
  });
});
