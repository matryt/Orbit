import React from 'react';
import { useTranslation } from 'react-i18next';
import { Monitor, Moon, Sun } from 'lucide-react';
import { useOrbitStore } from '../../store/useOrbitStore';
import { LOCKED_LANGUAGE, type LanguagePreference } from '../../i18n/language';
import { EditorSetting } from './EditorSetting';
import { LogsSetting } from './LogsSetting';
import type { ThemePreference } from '../../lib/theme';

const THEME_OPTIONS: { value: ThemePreference; Icon: React.ElementType }[] = [
  { value: 'light', Icon: Sun },
  { value: 'dark', Icon: Moon },
  { value: 'system', Icon: Monitor },
];

const LANGUAGE_OPTIONS: LanguagePreference[] = ['system', 'fr', 'en'];

/** Theme, language, text editor (all apply immediately) and log files. */
export const GeneralSection: React.FC = () => {
  const { t } = useTranslation();
  const theme = useOrbitStore((s) => s.theme);
  const setTheme = useOrbitStore((s) => s.setTheme);
  const language = useOrbitStore((s) => s.language);
  const setLanguage = useOrbitStore((s) => s.setLanguage);

  return (
    <div className="p-4 space-y-5 overflow-y-auto flex-1">
      <fieldset>
        <legend className="mb-2 font-medium text-fg">{t('theme.groupLabel')}</legend>
        <div className="grid grid-cols-3 gap-2">
          {THEME_OPTIONS.map(({ value, Icon }) => (
            <label
              key={value}
              className={`flex flex-col items-center gap-2 px-2 py-3 rounded-lg border cursor-pointer transition-colors focus-within:ring-1 focus-within:ring-indigo-500/60 ${
                theme === value
                  ? 'border-indigo-500/50 bg-indigo-500/10 text-fg'
                  : 'border-border-subtle text-fg-muted hover:text-fg hover:bg-fill-hover'
              }`}
            >
              <input
                type="radio"
                name="settings-theme"
                value={value}
                checked={theme === value}
                onChange={() => setTheme(value)}
                className="sr-only"
              />
              <Icon className="w-4 h-4" />
              <span>{t(`theme.${value}`)}</span>
            </label>
          ))}
        </div>
      </fieldset>

      {/* Hidden while the UI language is locked (partial translation). */}
      {LOCKED_LANGUAGE === null && (
        <label className="block space-y-2">
          <span className="block font-medium text-fg">{t('language.groupLabel')}</span>
          <select
            value={language}
            onChange={(e) => setLanguage(e.target.value as LanguagePreference)}
            className="w-56 bg-surface-muted border border-border-light rounded-md px-3 py-1.5 text-fg focus:outline-none focus:border-indigo-500/50"
          >
            {LANGUAGE_OPTIONS.map((value) => (
              <option key={value} value={value}>
                {t(`language.${value}`)}
              </option>
            ))}
          </select>
        </label>
      )}

      <EditorSetting />

      <LogsSetting />
    </div>
  );
};
