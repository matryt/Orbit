import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_LANGUAGE_PREFERENCE,
  FALLBACK_LANGUAGE,
  LANGUAGE_STORAGE_KEY,
  effectiveLanguagePreference,
  loadLanguagePreference,
  matchSystemLanguage,
  parseLanguagePreference,
  resolveLanguage,
  saveLanguagePreference,
} from './language.ts';

function memoryStorage(initial: Record<string, string> = {}) {
  const data = new Map(Object.entries(initial));
  return {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => void data.set(key, value),
    data,
  };
}

describe('language', () => {
  describe('parseLanguagePreference', () => {
    it('accepts supported preferences', () => {
      assert.equal(parseLanguagePreference('system'), 'system');
      assert.equal(parseLanguagePreference('fr'), 'fr');
      assert.equal(parseLanguagePreference('en'), 'en');
    });

    it('rejects null, empty, and unknown values', () => {
      assert.equal(parseLanguagePreference(null), null);
      assert.equal(parseLanguagePreference(undefined), null);
      assert.equal(parseLanguagePreference(''), null);
      assert.equal(parseLanguagePreference('de'), null);
      assert.equal(parseLanguagePreference('fr-FR'), null);
    });
  });

  describe('matchSystemLanguage', () => {
    it('matches on the base language, case-insensitively', () => {
      assert.equal(matchSystemLanguage(['fr-CA']), 'fr');
      assert.equal(matchSystemLanguage(['EN_us']), 'en');
    });

    it('returns the first supported locale in priority order', () => {
      assert.equal(matchSystemLanguage(['de-DE', 'fr-FR', 'en-US']), 'fr');
    });

    it('falls back when no locale is supported', () => {
      assert.equal(matchSystemLanguage(['de-DE', 'ja']), FALLBACK_LANGUAGE);
      assert.equal(matchSystemLanguage([]), FALLBACK_LANGUAGE);
    });
  });

  describe('resolveLanguage', () => {
    it('returns explicit languages regardless of the system locale', () => {
      assert.equal(resolveLanguage('fr', ['en-US']), 'fr');
      assert.equal(resolveLanguage('en', ['fr-FR']), 'en');
    });

    it('follows the system locale when set to system', () => {
      assert.equal(resolveLanguage('system', ['fr-FR']), 'fr');
      assert.equal(resolveLanguage('system', ['en-GB']), 'en');
    });
  });

  describe('language lock', () => {
    it('overrides the preference while a language is locked', () => {
      assert.equal(effectiveLanguagePreference('system', 'fr'), 'fr');
      assert.equal(effectiveLanguagePreference('en', 'fr'), 'fr');
      assert.equal(resolveLanguage(effectiveLanguagePreference('system', 'fr'), ['en-US']), 'fr');
    });

    it('keeps the preference when unlocked', () => {
      assert.equal(effectiveLanguagePreference('system', null), 'system');
      assert.equal(effectiveLanguagePreference('en', null), 'en');
    });
  });

  describe('persistence', () => {
    it('defaults when nothing or garbage is stored', () => {
      assert.equal(loadLanguagePreference(memoryStorage()), DEFAULT_LANGUAGE_PREFERENCE);
      assert.equal(
        loadLanguagePreference(memoryStorage({ [LANGUAGE_STORAGE_KEY]: 'klingon' })),
        DEFAULT_LANGUAGE_PREFERENCE
      );
      assert.equal(loadLanguagePreference(null), DEFAULT_LANGUAGE_PREFERENCE);
    });

    it('round-trips a saved preference', () => {
      const storage = memoryStorage();
      saveLanguagePreference('en', storage);
      assert.equal(storage.data.get(LANGUAGE_STORAGE_KEY), 'en');
      assert.equal(loadLanguagePreference(storage), 'en');
    });

    it('swallows storage failures', () => {
      const throwing = {
        getItem: () => {
          throw new Error('denied');
        },
        setItem: () => {
          throw new Error('denied');
        },
      };
      assert.equal(loadLanguagePreference(throwing), DEFAULT_LANGUAGE_PREFERENCE);
      assert.doesNotThrow(() => saveLanguagePreference('fr', throwing));
    });
  });
});
