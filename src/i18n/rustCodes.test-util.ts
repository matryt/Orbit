/**
 * Scans the Rust sources for translation codes, for the tests that check every code the
 * backend emits has a translation. Test-only helper (node:test, no i18next).
 */
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

export const RUST_SRC = join(import.meta.dirname, '..', '..', 'src-tauri', 'src');

export const CODE = String.raw`[a-z][a-z0-9_]*\.[a-z][a-z0-9_]*`;

export type Catalog = { [key: string]: string | Catalog };

function rustFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return rustFiles(path);
    return entry.name.endsWith('.rs') ? [path] : [];
  });
}

/** Rust sources, minus the files that only define the helpers (they test them with placeholders). */
export function rustSources(excluded: string[]): { file: string; source: string }[] {
  return rustFiles(RUST_SRC)
    .filter((file) => !excluded.some((name) => file.endsWith(join('src', name))))
    .map((file) => ({ file, source: readFileSync(file, 'utf8') }));
}

/** Bodies of every `fn <name>(…) … { … }` in `source` (brace-matched). */
export function functionBodies(source: string, name: string): string[] {
  const bodies: string[] = [];
  const header = new RegExp(String.raw`\bfn ${name}\s*\(`, 'g');
  for (const match of source.matchAll(header)) {
    const open = source.indexOf('{', match.index);
    if (open < 0) continue;
    let depth = 0;
    for (let i = open; i < source.length; i++) {
      if (source[i] === '{') depth++;
      else if (source[i] === '}' && --depth === 0) {
        bodies.push(source.slice(open + 1, i));
        break;
      }
    }
  }
  return bodies;
}

/** Every `"x.y"` string literal of the bodies of the functions named `names`. */
export function codesReturnedBy(source: string, names: string[]): string[] {
  const literal = new RegExp(String.raw`"(${CODE})"`, 'g');
  return names
    .flatMap((name) => functionBodies(source, name))
    .flatMap((body) => [...body.matchAll(literal)].map((m) => m[1]));
}

/**
 * Whether `code` resolves to a string in `catalog`; `plural` also accepts i18next plural
 * forms (`<last>_one` / `<last>_other`).
 */
export function hasKey(catalog: Catalog, code: string, plural = false): boolean {
  const parts = code.split('.');
  const last = parts.pop() as string;
  let node: string | Catalog = catalog;
  for (const part of parts) {
    if (typeof node !== 'object' || !(part in node)) return false;
    node = node[part];
  }
  if (typeof node !== 'object') return false;
  if (typeof node[last] === 'string') return true;
  return plural && typeof node[`${last}_other`] === 'string' && typeof node[`${last}_one`] === 'string';
}

export function missingCodes(codes: Iterable<string>, catalog: Catalog, plural = false): string[] {
  return [...new Set(codes)].filter((code) => !hasKey(catalog, code, plural)).sort();
}
