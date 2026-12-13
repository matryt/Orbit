import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { CODE, codesReturnedBy, functionBodies, missingCodes, rustSources } from './rustCodes.test-util.ts';

const LOCALES = join(import.meta.dirname, 'locales');

// `LogLine::info("x.y")` and the other coded constructors (not `LogLine::error(&err)`).
const LOG_CONSTRUCTOR = String.raw`\bLogLine::(?:info|ok|warn|hint|fail)\(`;
const LOG_LITERAL = new RegExp(String.raw`${LOG_CONSTRUCTOR}\s*"(${CODE})"`, 'g');
const LOG_DYNAMIC_ARG = new RegExp(String.raw`${LOG_CONSTRUCTOR}\s*([^"\s][^)\n]*\)?)`, 'g');
// Helpers whose returned codes are passed to the constructors above.
const LOG_CODE_HELPERS = ['log_code', 'hint_code'];

function extractLogCodes(source: string): string[] {
  return [...[...source.matchAll(LOG_LITERAL)].map((m) => m[1]), ...codesReturnedBy(source, LOG_CODE_HELPERS)];
}

function undiscoverableLogCalls(source: string): string[] {
  const helperCall = new RegExp(String.raw`\.(?:${LOG_CODE_HELPERS.join('|')})\(\)$`);
  return [...source.matchAll(LOG_DYNAMIC_ARG)].map((m) => m[1].trim()).filter((arg) => !helperCall.test(arg));
}

// connection_log.rs defines `LogLine` and tests it with placeholder codes.
const sources = rustSources(['connection_log.rs']);
const used = new Set(sources.flatMap(({ source }) => extractLogCodes(source)));
// Codes of the lines built by the frontend itself (`localLogLine(level, code, …)`).
const FRONTEND_FILES = ['components/modals/NewConnectionModal.tsx', 'services/storageApi.ts'];
const frontendUsed = new Set(
  FRONTEND_FILES.flatMap((file) =>
    [...readFileSync(join(import.meta.dirname, '..', file), 'utf8').matchAll(/localLogLine\(\s*'\w+',\s*'([\w.]+)'/g)].map(
      (m) => m[1]
    )
  )
);

describe('connection log codes', () => {
  it('finds log codes in the Rust sources and the frontend', () => {
    assert.ok(used.has('sftp.start'));
    assert.ok(used.has('agent.hint_empty_macos'), 'codes returned by hint_code() are found');
    assert.ok(frontendUsed.has('validation.host_required'));
  });

  it('every coded log line uses a literal code or a code helper', () => {
    const offenders = sources.flatMap(({ file, source }) =>
      undiscoverableLogCalls(source).map((arg) => `${file}: LogLine(${arg})`)
    );
    assert.deepEqual(offenders, []);
  });

  it('flags dynamic codes that the scan cannot see', () => {
    assert.deepEqual(undiscoverableLogCalls('LogLine::info(code)'), ['code)']);
    assert.deepEqual(undiscoverableLogCalls('LogLine::hint(failure.hint_code())'), []);
    assert.deepEqual(undiscoverableLogCalls('LogLine::ok("a.b")'), []);
  });

  it('extracts the bodies of named functions', () => {
    assert.deepEqual(functionBodies('fn a() { { x } } fn b() { y }', 'a'), [' { x } ']);
  });

  for (const language of ['fr', 'en']) {
    it(`every log code has a ${language} translation`, () => {
      const catalog = JSON.parse(readFileSync(join(LOCALES, language, 'connection.json'), 'utf8')).logs;
      assert.deepEqual(missingCodes([...used, ...frontendUsed], catalog, true), []);
    });
  }
});
