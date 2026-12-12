import i18n from 'i18next';
import { initReactI18next } from 'react-i18next';
import { DEFAULT_NAMESPACE, NAMESPACES, resources } from './resources';
import {
  SupportedLanguage,
  effectiveLanguagePreference,
  getSystemLocales,
  loadLanguagePreference,
  resolveLanguage,
} from './language';

function applyLanguageToDocument(language: SupportedLanguage): void {
  if (typeof document !== 'undefined' && document.documentElement) {
    document.documentElement.lang = language;
  }
}

const initialLanguage = resolveLanguage(
  effectiveLanguagePreference(loadLanguagePreference()),
  getSystemLocales()
);

void i18n.use(initReactI18next).init({
  resources,
  lng: initialLanguage,
  // Missing keys fall back to French, the reference language.
  fallbackLng: 'fr',
  ns: NAMESPACES,
  defaultNS: DEFAULT_NAMESPACE,
  // React already escapes rendered values.
  interpolation: { escapeValue: false },
});

applyLanguageToDocument(initialLanguage);

/** Switches the active UI language; no-op when already active. */
export function changeLanguage(language: SupportedLanguage): void {
  applyLanguageToDocument(language);
  if (i18n.language !== language) {
    void i18n.changeLanguage(language);
  }
}

/** Active UI language, usable as a BCP 47 locale for Intl / toLocale* APIs. */
export function currentLanguage(): SupportedLanguage {
  return (i18n.resolvedLanguage ?? i18n.language) as SupportedLanguage;
}

export default i18n;
