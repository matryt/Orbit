import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { SUPPORTED_LANGUAGES } from './language.ts';

const LOCALES_DIR = join(import.meta.dirname, 'locales');
const REFERENCE = 'fr';

type Tree = { [key: string]: string | Tree };

function loadNamespaces(language: string): Map<string, Tree> {
  const dir = join(LOCALES_DIR, language);
  const namespaces = new Map<string, Tree>();
  for (const file of readdirSync(dir).filter((f) => f.endsWith('.json')).sort()) {
    namespaces.set(file.replace(/\.json$/, ''), JSON.parse(readFileSync(join(dir, file), 'utf8')));
  }
  return namespaces;
}

/** Flattens nested keys to dotted paths → leaf values. */
function flatten(tree: Tree, prefix = ''): Map<string, unknown> {
  const out = new Map<string, unknown>();
  for (const [key, value] of Object.entries(tree)) {
    const path = prefix ? `${prefix}.${key}` : key;
    if (value !== null && typeof value === 'object') {
      for (const [k, v] of flatten(value, path)) out.set(k, v);
    } else {
      out.set(path, value);
    }
  }
  return out;
}

function placeholders(value: string): string[] {
  return [...value.matchAll(/\{\{\s*([\w.]+)[^}]*\}\}/g)].map((m) => m[1]).sort();
}

const reference = loadNamespaces(REFERENCE);

describe('locales', () => {
  it('every supported language has a locale folder', () => {
    const folders = readdirSync(LOCALES_DIR).sort();
    assert.deepEqual(folders, [...SUPPORTED_LANGUAGES].sort());
  });

  for (const language of SUPPORTED_LANGUAGES) {
    describe(language, () => {
      const namespaces = loadNamespaces(language);

      it('has the same namespaces as the reference language', () => {
        assert.deepEqual([...namespaces.keys()], [...reference.keys()]);
      });

      for (const [ns, refTree] of reference) {
        it(`${ns}: has the same keys, non-empty strings and placeholders`, () => {
          const refKeys = flatten(refTree);
          const keys = flatten(namespaces.get(ns) ?? {});
          assert.deepEqual([...keys.keys()].sort(), [...refKeys.keys()].sort());

          for (const [key, value] of keys) {
            assert.equal(typeof value, 'string', `${language}/${ns}:${key} must be a string`);
            assert.ok((value as string).trim().length > 0, `${language}/${ns}:${key} is empty`);
            assert.deepEqual(
              placeholders(value as string),
              placeholders(refKeys.get(key) as string),
              `${language}/${ns}:${key} placeholders differ from ${REFERENCE}`
            );
          }
        });
      }
    });
  }
});
