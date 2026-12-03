/**
 * Theme preference, resolution ('system' | 'light' | 'dark'), and persistence.
 */

export type ThemePreference = 'system' | 'light' | 'dark';
export type ResolvedTheme = 'light' | 'dark';

export const THEME_STORAGE_KEY = 'orbit_theme';
export const DEFAULT_THEME: ThemePreference = 'dark';

type ThemeStorage = Pick<Storage, 'getItem' | 'setItem'>;

function defaultStorage(): ThemeStorage | null {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

export function parseThemePreference(raw: string | null | undefined): ThemePreference | null {
  if (raw === 'system' || raw === 'light' || raw === 'dark') {
    return raw;
  }
  return null;
}

export function loadThemePreference(storage: ThemeStorage | null = defaultStorage()): ThemePreference {
  try {
    return parseThemePreference(storage?.getItem(THEME_STORAGE_KEY)) ?? DEFAULT_THEME;
  } catch {
    return DEFAULT_THEME;
  }
}

export function saveThemePreference(
  theme: ThemePreference,
  storage: ThemeStorage | null = defaultStorage()
): void {
  try {
    storage?.setItem(THEME_STORAGE_KEY, theme);
  } catch {
    // Ignore quota / disabled storage errors.
  }
}

export function getSystemPrefersDark(): boolean {
  try {
    return typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      ? window.matchMedia('(prefers-color-scheme: dark)').matches
      : true;
  } catch {
    return true;
  }
}

export function resolveTheme(preference: ThemePreference, systemPrefersDark: boolean): ResolvedTheme {
  if (preference === 'system') {
    return systemPrefersDark ? 'dark' : 'light';
  }
  return preference;
}

export function applyThemeToDocument(resolved: ResolvedTheme, doc: Document | undefined = globalThis.document): void {
  if (!doc?.documentElement) return;
  const root = doc.documentElement;
  root.classList.toggle('dark', resolved === 'dark');
  root.style.colorScheme = resolved;
}
