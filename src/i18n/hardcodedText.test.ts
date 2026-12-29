import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { findHardcodedText, looksFrench, rustStringLiterals } from './hardcodedText.test-util.ts';
import { rustSources } from './rustCodes.test-util.ts';

const SRC = join(import.meta.dirname, '..');

/** Names, technical terms and example values: identical in every language. */
const ALLOWED = new Set<string>([
  // Names and technical terms
  'Orbit', 'Kubernetes', 'SFTP (SSH)', 'Amazon S3 / R2 / MinIO', 'OpenSSH (.ssh/config)', 'Port', 'Access Key ID',
  'Secret Access Key', 'HTTP', 'HTTP CONNECT', 'SOCKS5', 'ROOT', 'user', 'group', 'others', 'drwxr-xr-x', '-rw-r--r--',
  'ssh-agent, 1Password, Secretive…', 'id_ed25519', 'id_rsa', 'orbit-storage',
  // Example values of the form fields
  '~/.ssh/config', '~/.ssh/id_ed25519', '~/.kube/config', '~/repos/infra/orbit-servers.json', 'my-bucket',
  'https://<account_id>.r2.cloudflarestorage.com', 'auto / eu-west-3', 'AKIAIOSFODNN7EXAMPLE', 'root / ubuntu / deploy',
  'bastion-user', 'proxy-user', 'proxy.example.com', 'localhost .intranet.example.com',
  // Browser preview only (`vite` without Tauri)
  'Local editing requires the desktop app',
]);

/** Holds both languages itself: the crash screens must work without i18next. `tsc` checks its keys. */
const CRASH_TEXTS = join('i18n', 'crashTexts.ts');

const frontendFiles = readdirSync(SRC, { recursive: true, encoding: 'utf8' }).filter(
  (file) => /\.tsx?$/.test(file) && !/\.test(-util)?\.ts$|\.d\.ts$/.test(file) && file !== CRASH_TEXTS
);

describe('hard-coded text', () => {
  it('the frontend takes every displayed text from the locale files', () => {
    assert.ok(frontendFiles.some((file) => file.endsWith(join('store', 'useOrbitStore.ts'))));
    const offenders = frontendFiles.flatMap((file) =>
      findHardcodedText(file, readFileSync(join(SRC, file), 'utf8'), ALLOWED).map(
        ({ line, text, reason }) => `src/${file.split(sep).join('/')}:${line} [${reason}] ${text}`
      )
    );
    assert.deepEqual(offenders, [], 'Move these texts to src/i18n/locales (or ALLOWED for names and examples)');
  });

  it('the backend holds no French text: messages are English, with a translation code', () => {
    const offenders = rustSources([]).flatMap(({ file, source }) =>
      rustStringLiterals(source)
        .filter(({ text }) => looksFrench(text))
        .map(({ line, text }) => `${relative(join(SRC, '..'), file)}:${line} ${text}`)
    );
    assert.deepEqual(offenders, [], 'Use coded("group.name", "English text") and translate the code in errors.json');
  });

  it('the English locale holds no French text', () => {
    const dir = join(SRC, 'i18n', 'locales', 'en');
    const offenders = readdirSync(dir).flatMap((file) =>
      [...readFileSync(join(dir, file), 'utf8').matchAll(/"(\w+)": "((?:[^"\\]|\\.)*)"/g)]
        // The language selector shows each language under its own name.
        .filter(([, key, value]) => looksFrench(value) && !(key === 'fr' && value === 'Français'))
        .map(([, key, value]) => `${file}: ${key} = ${value}`)
    );
    assert.deepEqual(offenders, []);
  });

  describe('detection', () => {
    const texts = (source: string) => findHardcodedText('x.tsx', source).map(({ text }) => text);

    it('finds displayed text in any language', () => {
      assert.deepEqual(texts('<p>Hello there</p>'), ['Hello there']);
      assert.deepEqual(texts('<p>{ok ? "Yes" : "No"}</p>'), ['Yes', 'No']);
      assert.deepEqual(texts('<p>{t("a") || `Copy of ${name}`}</p>'), ['Copy of …']);
      assert.deepEqual(texts('<button title="Close" />'), ['Close']);
      assert.deepEqual(texts('<button aria-label={open ? "Hide" : t("show")} />'), ['Hide']);
      assert.deepEqual(texts('set({ connectionError: `Failed: ${e}` })'), ['Failed: …']);
      assert.deepEqual(texts('throw new Error("Not found")'), ['Not found']);
      assert.deepEqual(texts('errorMessage(err, "Failed")'), ['Failed']);
      assert.deepEqual(texts('window.confirm("Sure?")'), ['Sure?']);
    });

    it('finds French text anywhere, except in comments', () => {
      assert.deepEqual(texts('throw new Error("Nom de fichier invalide")'), ['Nom de fichier invalide']);
      assert.deepEqual(texts('const m = `Échec : ${e}`'), ['Échec : …']);
      assert.deepEqual(texts('// Échec\nconst a = 1; /* invalide */'), []);
    });

    it('ignores code strings and translated text', () => {
      assert.deepEqual(texts('<p className="flex gap-2">{t("a.b")}</p>'), []);
      assert.deepEqual(texts('<p>{state === "error" && t("a.b")} — 1/2</p>'), []);
      assert.deepEqual(texts('invoke("open_file", { path })'), []);
    });

    it('reads Rust literals without comments, chars, lifetimes nor tests', () => {
      const source = [
        `// "commentaire"`,
        `fn f<'a>(c: char) { let q = '"'; g("one \\"two\\"", r#"raw "x""#); }`,
        `#[cfg(test)]`,
        `mod tests { const X: &str = "introuvable"; }`,
      ].join('\n');
      assert.deepEqual(
        rustStringLiterals(source).map(({ text }) => text),
        ['one \\"two\\"', 'raw "x"']
      );
    });
  });
});
