/**
 * UI language preference ('system' | 'fr' | 'en'), resolution and persistence.
 *
 * Kept free of i18next imports so it can be unit-tested with node:test.
 */

export const SUPPORTED_LANGUAGES = ['fr', 'en'] as const;
export type SupportedLanguage = (typeof SUPPORTED_LANGUAGES)[number];
export type LanguagePreference = 'system' | SupportedLanguage;

export const LANGUAGE_STORAGE_KEY = 'orbit_language';
export const DEFAULT_LANGUAGE_PREFERENCE: LanguagePreference = 'system';
/** Language used when the OS locale is not supported. */
export const FALLBACK_LANGUAGE: SupportedLanguage = 'en';
/**
 * Language forced while the UI is only partly translated (i18n phases 3b–4 pending).
 * The stored preference is left untouched so it applies again once this is set back to null,
 * which also re-enables the language selector.
 */
export const LOCKED_LANGUAGE: SupportedLanguage | null = 'fr';

type LanguageStorage = Pick<Storage, 'getItem' | 'setItem'>;

function defaultStorage(): LanguageStorage | null {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

function isSupportedLanguage(value: string): value is SupportedLanguage {
  return (SUPPORTED_LANGUAGES as readonly string[]).includes(value);
}

export function parseLanguagePreference(raw: string | null | undefined): LanguagePreference | null {
  if (raw === 'system') return raw;
  if (raw && isSupportedLanguage(raw)) return raw;
  return null;
}

export function loadLanguagePreference(
  storage: LanguageStorage | null = defaultStorage()
): LanguagePreference {
  try {
    return parseLanguagePreference(storage?.getItem(LANGUAGE_STORAGE_KEY)) ?? DEFAULT_LANGUAGE_PREFERENCE;
  } catch {
    return DEFAULT_LANGUAGE_PREFERENCE;
  }
}

/** Preference actually applied: the locked language when there is one, the user's choice otherwise. */
export function effectiveLanguagePreference(
  preference: LanguagePreference,
  lock: SupportedLanguage | null = LOCKED_LANGUAGE
): LanguagePreference {
  return lock ?? preference;
}

export function saveLanguagePreference(
  language: LanguagePreference,
  storage: LanguageStorage | null = defaultStorage()
): void {
  try {
    storage?.setItem(LANGUAGE_STORAGE_KEY, language);
  } catch {
    // Ignore quota / disabled storage errors.
  }
}

/** Locales reported by the webview, which mirror the OS settings. */
export function getSystemLocales(): readonly string[] {
  try {
    if (typeof navigator === 'undefined') return [];
    if (navigator.languages?.length) return navigator.languages;
    return navigator.language ? [navigator.language] : [];
  } catch {
    return [];
  }
}

/** Picks the first supported language among the system locales (e.g. 'fr-CA' → 'fr'). */
export function matchSystemLanguage(systemLocales: readonly string[]): SupportedLanguage {
  for (const locale of systemLocales) {
    const base = locale.toLowerCase().split(/[-_]/)[0];
    if (isSupportedLanguage(base)) return base;
  }
  return FALLBACK_LANGUAGE;
}

export function resolveLanguage(
  preference: LanguagePreference,
  systemLocales: readonly string[]
): SupportedLanguage {
  return preference === 'system' ? matchSystemLanguage(systemLocales) : preference;
}
