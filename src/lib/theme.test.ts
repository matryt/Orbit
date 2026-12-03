import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_THEME,
  THEME_STORAGE_KEY,
  loadThemePreference,
  parseThemePreference,
  resolveTheme,
  saveThemePreference,
} from './theme.ts';

describe('theme', () => {
  describe('parseThemePreference', () => {
    it('accepts valid theme preferences', () => {
      assert.equal(parseThemePreference('light'), 'light');
      assert.equal(parseThemePreference('dark'), 'dark');
      assert.equal(parseThemePreference('system'), 'system');
    });

    it('rejects null, empty, and unknown values', () => {
      assert.equal(parseThemePreference(null), null);
      assert.equal(parseThemePreference(undefined), null);
      assert.equal(parseThemePreference(''), null);
      assert.equal(parseThemePreference('sepia'), null);
    });
  });

  describe('resolveTheme', () => {
    it('returns explicit light or dark regardless of system setting', () => {
      assert.equal(resolveTheme('light', true), 'light');
      assert.equal(resolveTheme('light', false), 'light');
      assert.equal(resolveTheme('dark', true), 'dark');
      assert.equal(resolveTheme('dark', false), 'dark');
    });

    it('follows system preference when set to system', () => {
      assert.equal(resolveTheme('system', true), 'dark');
      assert.equal(resolveTheme('system', false), 'light');
    });
  });

  describe('persistence', () => {
    it('loads default theme when storage is empty or invalid', () => {
      const mem = new Map<string, string>();
      const storage = {
        getItem: (k: string) => mem.get(k) ?? null,
        setItem: (k: string, v: string) => {
          mem.set(k, v);
        },
      };
      assert.equal(loadThemePreference(storage), DEFAULT_THEME);
      mem.set(THEME_STORAGE_KEY, 'invalid');
      assert.equal(loadThemePreference(storage), DEFAULT_THEME);
    });

    it('saves and loads valid preferences', () => {
      const mem = new Map<string, string>();
      const storage = {
        getItem: (k: string) => mem.get(k) ?? null,
        setItem: (k: string, v: string) => {
          mem.set(k, v);
        },
      };
      saveThemePreference('light', storage);
      assert.equal(loadThemePreference(storage), 'light');
      saveThemePreference('system', storage);
      assert.equal(loadThemePreference(storage), 'system');
    });

    it('survives throwing or null storage', () => {
      const brokenStorage = {
        getItem: () => {
          throw new Error('blocked');
        },
        setItem: () => {
          throw new Error('blocked');
        },
      };
      assert.equal(loadThemePreference(null), DEFAULT_THEME);
      assert.equal(loadThemePreference(brokenStorage), DEFAULT_THEME);
      assert.doesNotThrow(() => saveThemePreference('light', null));
      assert.doesNotThrow(() => saveThemePreference('light', brokenStorage));
    });
  });
});
