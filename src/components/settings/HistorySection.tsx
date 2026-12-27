import React, { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { CheckCircle2, Trash2 } from 'lucide-react';
import { useOrbitStore } from '../../store/useOrbitStore';
import { storageApi } from '../../services/storageApi';
import { errorMessage } from '../../i18n/errors';
import { HISTORY_MAX_ENTRIES, HISTORY_MIN_ENTRIES, clampMaxEntries } from '../../lib/history';

/** Action history: recording, number of entries kept, and clearing. */
export const HistorySection: React.FC = () => {
  const { t } = useTranslation('history');
  const settings = useOrbitStore((s) => s.historySettings);
  const saveHistorySettings = useOrbitStore((s) => s.saveHistorySettings);
  const clearHistory = useOrbitStore((s) => s.clearHistory);
  const revision = useOrbitStore((s) => s.historyRevision);
  /** `null` until loaded: turning the history off must know whether there is something to erase. */
  const [entryCount, setEntryCount] = useState<number | null>(null);
  const [enabled, setEnabled] = useState(settings?.enabled === true);
  const [maxEntries, setMaxEntries] = useState(String(settings?.maxEntries ?? 100));
  const [step, setStep] = useState<'edit' | 'disable' | 'clear'>('edit');
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);

  useEffect(() => {
    let cancelled = false;
    storageApi
      .historyList()
      .then((list) => !cancelled && setEntryCount(list.length))
      .catch((err) => {
        if (cancelled) return;
        setEntryCount(0);
        setError(t('loadFailed', { error: errorMessage(err) }));
      });
    return () => {
      cancelled = true;
    };
  }, [revision, t]);

  const save = async (clearExisting: boolean) => {
    setError(null);
    setSaved(false);
    try {
      await saveHistorySettings({ enabled, maxEntries: clampMaxEntries(Number(maxEntries)) }, clearExisting);
      setStep('edit');
      setSaved(true);
    } catch (err) {
      setError(t('settings.saveFailed', { error: errorMessage(err) }));
    }
  };

  const submit = () => {
    // Turning the history off asks what to do with what was already recorded.
    if (settings?.enabled === true && !enabled && entryCount) {
      setSaved(false);
      setStep('disable');
    } else void save(false);
  };

  const clear = async () => {
    setError(null);
    try {
      await clearHistory();
      setStep('edit');
    } catch (err) {
      setError(errorMessage(err));
    }
  };

  const button =
    'px-2.5 py-1 rounded border border-border-subtle hover:bg-fill-subtle text-fg-muted hover:text-fg transition-colors';

  return (
    <div className="p-4 flex flex-col gap-3 overflow-y-auto flex-1">
      {step === 'edit' && (
        <>
          <label className="flex items-center gap-2 cursor-pointer">
            <input
              type="checkbox"
              checked={enabled}
              onChange={(e) => {
                setEnabled(e.target.checked);
                setSaved(false);
              }}
              className="accent-indigo-500"
            />
            <span className="text-fg">{t('settings.enabled')}</span>
          </label>
          <label className="flex items-center gap-2">
            <span className="text-fg-secondary">{t('settings.maxEntries')}</span>
            <input
              type="number"
              min={HISTORY_MIN_ENTRIES}
              max={HISTORY_MAX_ENTRIES}
              step={10}
              value={maxEntries}
              onChange={(e) => {
                setMaxEntries(e.target.value);
                setSaved(false);
              }}
              onBlur={() => setMaxEntries(String(clampMaxEntries(Number(maxEntries))))}
              className="w-24 px-2 py-1 rounded bg-surface-inset border border-border-subtle text-fg font-mono focus:outline-none focus:border-indigo-500/60"
            />
            <span className="text-[11px] text-fg-muted">
              {HISTORY_MIN_ENTRIES}–{HISTORY_MAX_ENTRIES}
            </span>
          </label>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={submit}
              disabled={entryCount === null}
              className="px-3 py-1 rounded bg-indigo-600 hover:bg-indigo-500 text-white font-medium transition-colors disabled:opacity-50"
            >
              {t('settings.save')}
            </button>
            <span className="flex-1" />
            {entryCount !== null && entryCount > 0 && (
              <button
                type="button"
                onClick={() => {
                  setSaved(false);
                  setStep('clear');
                }}
                className="flex items-center gap-1 px-2.5 py-1 rounded border border-border-subtle hover:bg-red-500/15 text-fg-muted hover:text-red-600 dark:hover:text-red-400 transition-colors"
              >
                <Trash2 className="w-3 h-3" />
                {t('actions.clear')}
              </button>
            )}
          </div>
        </>
      )}

      {step === 'disable' && (
        <>
          <span className="font-medium text-fg">{t('settings.disableTitle')}</span>
          <span>{t('settings.disableQuestion', { count: entryCount ?? 0 })}</span>
          <div className="flex items-center gap-2">
            <button type="button" onClick={() => save(false)} className={button}>
              {t('settings.keep')}
            </button>
            <button
              type="button"
              onClick={() => save(true)}
              className="px-2.5 py-1 rounded bg-red-600 hover:bg-red-500 text-white transition-colors"
            >
              {t('settings.erase')}
            </button>
            <button type="button" onClick={() => setStep('edit')} className={button}>
              {t('settings.cancel')}
            </button>
          </div>
        </>
      )}

      {step === 'clear' && (
        <>
          <span>{t('settings.clearConfirm')}</span>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={clear}
              className="px-2.5 py-1 rounded bg-red-600 hover:bg-red-500 text-white transition-colors"
            >
              {t('settings.clearYes')}
            </button>
            <button type="button" onClick={() => setStep('edit')} className={button}>
              {t('settings.cancel')}
            </button>
          </div>
        </>
      )}

      {saved && !error && (
        <span className="text-emerald-600 dark:text-emerald-400 flex items-center gap-1.5">
          <CheckCircle2 className="w-3.5 h-3.5" />
          {t('settings.saved')}
        </span>
      )}
      {error && <span className="text-[11px] text-red-600 dark:text-red-400">{error}</span>}
    </div>
  );
};
