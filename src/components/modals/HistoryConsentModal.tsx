import React, { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { History, Lock } from 'lucide-react';
import { useOrbitStore } from '../../store/useOrbitStore';
import { errorMessage } from '../../i18n/errors';
import {
  HISTORY_DEFAULT_ENTRIES,
  HISTORY_MAX_ENTRIES,
  HISTORY_MIN_ENTRIES,
  clampMaxEntries,
  needsHistoryConsent,
} from '../../lib/history';

/** Asked once: the history records nothing until the user accepts it. */
export const HistoryConsentModal: React.FC = () => {
  const { t } = useTranslation('history');
  const historySettings = useOrbitStore((s) => s.historySettings);
  const saveHistorySettings = useOrbitStore((s) => s.saveHistorySettings);
  const [maxEntries, setMaxEntries] = useState(String(HISTORY_DEFAULT_ENTRIES));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  if (!needsHistoryConsent(historySettings)) return null;

  const answer = async (enabled: boolean) => {
    setSaving(true);
    setError(null);
    try {
      await saveHistorySettings({ enabled, maxEntries: clampMaxEntries(Number(maxEntries)) });
    } catch (err) {
      setError(t('settings.saveFailed', { error: errorMessage(err) }));
      setSaving(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/60 backdrop-blur-sm animate-in fade-in duration-150">
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="history-consent-title"
        className="w-full max-w-md bg-surface-elevated border border-border-light rounded-2xl shadow-2xl overflow-hidden flex flex-col text-fg-secondary"
      >
        <div className="px-6 py-4 border-b border-border-subtle flex items-center gap-2.5 bg-surface-muted/60">
          <div className="w-8 h-8 rounded-xl bg-indigo-500/10 border border-indigo-500/20 flex items-center justify-center text-indigo-500 dark:text-indigo-400">
            <History className="w-4 h-4" />
          </div>
          <div>
            <h2 id="history-consent-title" className="text-sm font-semibold text-fg">
              {t('consent.title')}
            </h2>
            <p className="text-[11px] text-fg-muted">{t('consent.subtitle')}</p>
          </div>
        </div>

        <div className="p-6 flex flex-col gap-4 text-xs leading-relaxed">
          <p>{t('consent.intro')}</p>
          <div className="p-3 rounded-xl bg-surface-inset border border-border-subtle flex items-start gap-2 text-fg-muted">
            <Lock className="w-3.5 h-3.5 mt-0.5 flex-shrink-0" />
            <span>{t('consent.local')}</span>
          </div>
          <label className="flex flex-col gap-1.5">
            <span className="font-medium text-fg">{t('consent.sizeLabel')}</span>
            <input
              type="number"
              min={HISTORY_MIN_ENTRIES}
              max={HISTORY_MAX_ENTRIES}
              step={10}
              value={maxEntries}
              onChange={(e) => setMaxEntries(e.target.value)}
              onBlur={() => setMaxEntries(String(clampMaxEntries(Number(maxEntries))))}
              className="w-28 px-2.5 py-1.5 rounded-lg bg-surface-inset border border-border-subtle text-fg font-mono focus:outline-none focus:border-indigo-500/60"
            />
            <span className="text-[11px] text-fg-muted">
              {t('consent.sizeHint', { min: HISTORY_MIN_ENTRIES, max: HISTORY_MAX_ENTRIES })}
            </span>
          </label>
          <p className="text-[11px] text-fg-muted">{t('consent.later')}</p>
          {error && <p className="text-[11px] text-red-600 dark:text-red-400">{error}</p>}
        </div>

        <div className="px-6 py-3.5 border-t border-border-subtle flex items-center justify-end gap-2 bg-surface-muted/40">
          <button
            type="button"
            disabled={saving}
            onClick={() => answer(false)}
            className="px-3.5 py-1.5 rounded-lg hover:bg-fill-hover text-xs text-fg-secondary hover:text-fg transition-colors disabled:opacity-50"
          >
            {t('consent.decline')}
          </button>
          <button
            type="button"
            disabled={saving}
            onClick={() => answer(true)}
            className="px-4 py-1.5 rounded-lg bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-medium shadow-lg shadow-indigo-600/20 transition-all disabled:opacity-50"
          >
            {t('consent.accept')}
          </button>
        </div>
      </div>
    </div>
  );
};
