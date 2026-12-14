import React, { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  AlertTriangle,
  Ban,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Clipboard,
  ClipboardCheck,
  Cloud,
  Loader2,
  RotateCw,
  Server,
  Settings2,
  Trash2,
  XCircle,
  Zap,
} from 'lucide-react';
import { useOrbitStore } from '../../store/useOrbitStore';
import { storageApi } from '../../services/storageApi';
import { errorMessage } from '../../i18n/errors';
import { formatBytes, formatDate, formatDateTimeFull } from '../../lib/utils';
import {
  HISTORY_MAX_ENTRIES,
  HISTORY_MIN_ENTRIES,
  clampMaxEntries,
  formatReport,
  isProblem,
  retryRequests,
} from '../../lib/history';
import { APP_VERSION } from '../../version';
import type { HistoryActionStatus, HistoryEntry } from '../../types';

const STATUS_STYLE: Record<HistoryActionStatus, { icon: React.ElementType; className: string }> = {
  running: { icon: Loader2, className: 'text-indigo-500 dark:text-indigo-400' },
  success: { icon: CheckCircle2, className: 'text-emerald-600 dark:text-emerald-400' },
  partial: { icon: AlertTriangle, className: 'text-amber-600 dark:text-amber-400' },
  failed: { icon: XCircle, className: 'text-red-600 dark:text-red-400' },
  cancelled: { icon: Ban, className: 'text-fg-subtle' },
  interrupted: { icon: Zap, className: 'text-orange-600 dark:text-orange-400' },
};

function baseName(path: string): string {
  return path.replace(/[/\\]+$/, '').split(/[/\\]/).pop() || path;
}

function useCopy(): [string | null, (key: string, text: string) => void] {
  const [copied, setCopied] = useState<string | null>(null);
  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(null), 1500);
    return () => window.clearTimeout(timer);
  }, [copied]);
  const copy = (key: string, text: string) => {
    navigator.clipboard
      .writeText(text)
      .then(() => setCopied(key))
      .catch((err) => console.warn('[Orbit] Clipboard write failed:', err));
  };
  return [copied, copy];
}

const EntryRow: React.FC<{
  entry: HistoryEntry;
  onRetry: (entry: HistoryEntry) => void;
  copied: boolean;
  onCopy: () => void;
}> = ({ entry, onRetry, copied, onCopy }) => {
  const { t } = useTranslation('history');
  const locale = useOrbitStore((s) => s.resolvedLanguage);
  const profile = useOrbitStore((s) => s.profiles.find((p) => p.id === entry.profileId));
  const [open, setOpen] = useState(false);

  const style = STATUS_STYLE[entry.status];
  const StatusIcon = style.icon;
  const started = new Date(entry.startedAt).toISOString();
  const hasDetails = isProblem(entry) || entry.error !== null || entry.failures.length > 0;
  const showFiles = entry.isFolder || entry.filesTotal > 1;
  const retryable = retryRequests(entry).length > 0;
  const retryBlocked = !profile
    ? t('actions.retryUnknownProfile')
    : profile.status !== 'connected'
      ? t('actions.retryNeedsConnection', { profile: profile.name })
      : null;

  return (
    <div className="rounded bg-surface-muted/50 border border-border-subtle text-xs">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className="w-full px-2.5 py-2 flex items-center gap-2 text-left"
        title={entry.destination ? `${entry.source}\n→ ${entry.destination}` : entry.source}
      >
        {open ? (
          <ChevronDown className="w-3 h-3 text-fg-muted flex-shrink-0" />
        ) : (
          <ChevronRight className="w-3 h-3 text-fg-muted flex-shrink-0" />
        )}
        <StatusIcon
          className={`w-3.5 h-3.5 flex-shrink-0 ${style.className} ${entry.status === 'running' ? 'animate-spin' : ''}`}
        />
        <span className="text-fg-muted flex-shrink-0">{t(`kind.${entry.kind}`)}</span>
        <span className="font-medium text-fg-secondary truncate">{baseName(entry.source)}</span>
        {entry.profileName && (
          <span className="flex items-center gap-1 text-[10px] px-1.5 py-0.5 rounded font-mono text-fg-muted bg-fill-subtle border border-border-subtle flex-shrink-0">
            {entry.storageType === 's3' ? (
              <Cloud className="w-3 h-3 text-amber-500 dark:text-amber-400/80" />
            ) : (
              <Server className="w-3 h-3 text-sky-500 dark:text-sky-400/80" />
            )}
            <span>{entry.profileName}</span>
          </span>
        )}
        <span className="flex-1" />
        {showFiles && (
          <span className="font-mono text-[11px] text-fg-muted flex-shrink-0">
            {t('files', { ok: entry.filesOk, count: entry.filesTotal })}
          </span>
        )}
        <span className={`text-[11px] font-medium flex-shrink-0 ${style.className}`}>{t(`status.${entry.status}`)}</span>
        <span
          className="font-mono text-[11px] text-fg-subtle flex-shrink-0 w-20 text-right"
          title={formatDateTimeFull(started, locale)}
        >
          {formatDate(started, new Date(), locale)}
        </span>
      </button>

      {open && (
        <div className="px-3 pb-2.5 pl-8 flex flex-col gap-1.5 text-[11px]">
          <div className="font-mono text-fg-muted break-all">
            {entry.source}
            {entry.destination && <> → {entry.destination}</>}
          </div>
          {entry.bytes > 0 && <div className="text-fg-muted">{formatBytes(entry.bytes)}</div>}
          {entry.status === 'interrupted' && (
            <div className="text-orange-700 dark:text-orange-300">{t('interruptedHint')}</div>
          )}
          {entry.error && <div className="text-red-600 dark:text-red-400 break-words">{errorMessage(entry.error)}</div>}
          {entry.failures.length > 0 && (
            <div className="flex flex-col gap-0.5">
              <span className="text-red-600 dark:text-red-400/90">
                {t('failedFiles', { count: entry.filesFailed })}
              </span>
              <ul className="max-h-24 overflow-y-auto pl-2 space-y-0.5 font-mono">
                {entry.failures.map((f) => (
                  <li key={f.source} className="truncate text-fg-muted" title={`${f.source}\n${errorMessage(f.error)}`}>
                    <span className="text-fg-secondary">{baseName(f.source)}</span>
                    <span className="text-red-600 dark:text-red-400/80"> : {errorMessage(f.error)}</span>
                  </li>
                ))}
                {entry.failedOmitted > 0 && (
                  <li className="text-fg-subtle">{t('omitted', { count: entry.failedOmitted })}</li>
                )}
              </ul>
            </div>
          )}
          <div className="flex items-center gap-1.5 pt-0.5">
            {retryable && (
              <button
                type="button"
                disabled={retryBlocked !== null}
                onClick={() => onRetry(entry)}
                title={retryBlocked ?? undefined}
                className="flex items-center gap-1 px-2 py-0.5 rounded border border-border-subtle hover:bg-indigo-500/15 text-fg-muted hover:text-indigo-600 dark:hover:text-indigo-300 transition-colors disabled:opacity-40 disabled:pointer-events-none"
              >
                <RotateCw className="w-3 h-3" />
                {t('actions.retry')}
              </button>
            )}
            {hasDetails && (
              <button
                type="button"
                onClick={onCopy}
                className="flex items-center gap-1 px-2 py-0.5 rounded border border-border-subtle hover:bg-fill-subtle text-fg-muted hover:text-fg transition-colors"
              >
                {copied ? <ClipboardCheck className="w-3 h-3" /> : <Clipboard className="w-3 h-3" />}
                {copied ? t('actions.copied') : t('actions.copyReport')}
              </button>
            )}
          </div>
        </div>
      )}
    </div>
  );
};

const SettingsView: React.FC<{ entryCount: number; onDone: () => void; onCleared: () => void }> = ({
  entryCount,
  onDone,
  onCleared,
}) => {
  const { t } = useTranslation('history');
  const settings = useOrbitStore((s) => s.historySettings);
  const saveHistorySettings = useOrbitStore((s) => s.saveHistorySettings);
  const [enabled, setEnabled] = useState(settings?.enabled === true);
  const [maxEntries, setMaxEntries] = useState(String(settings?.maxEntries ?? 100));
  const [step, setStep] = useState<'edit' | 'disable' | 'clear'>('edit');
  const [error, setError] = useState<string | null>(null);

  const save = async (clearExisting: boolean) => {
    setError(null);
    try {
      await saveHistorySettings({ enabled, maxEntries: clampMaxEntries(Number(maxEntries)) }, clearExisting);
      onDone();
    } catch (err) {
      setError(t('settings.saveFailed', { error: errorMessage(err) }));
    }
  };

  const submit = () => {
    // Turning the history off asks what to do with what was already recorded.
    if (settings?.enabled === true && !enabled && entryCount > 0) setStep('disable');
    else void save(false);
  };

  const clear = async () => {
    setError(null);
    try {
      await storageApi.historyClear();
      onCleared();
      setStep('edit');
    } catch (err) {
      setError(errorMessage(err));
    }
  };

  const button =
    'px-2.5 py-1 rounded border border-border-subtle hover:bg-fill-subtle text-fg-muted hover:text-fg transition-colors';

  return (
    <div className="p-3 flex flex-col gap-3 text-xs">
      {step === 'edit' && (
        <>
          <label className="flex items-center gap-2 cursor-pointer">
            <input type="checkbox" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} />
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
              onChange={(e) => setMaxEntries(e.target.value)}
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
              className="px-3 py-1 rounded bg-indigo-600 hover:bg-indigo-500 text-white font-medium transition-colors"
            >
              {t('settings.save')}
            </button>
            <button type="button" onClick={onDone} className={button}>
              {t('settings.cancel')}
            </button>
            <span className="flex-1" />
            {entryCount > 0 && (
              <button
                type="button"
                onClick={() => setStep('clear')}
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
          <span>{t('settings.disableQuestion', { count: entryCount })}</span>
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

      {error && <span className="text-[11px] text-red-600 dark:text-red-400">{error}</span>}
    </div>
  );
};

/** History tab of the transfer drawer. */
export const HistoryPanel: React.FC<{ onRetried: () => void }> = ({ onRetried }) => {
  const { t } = useTranslation('history');
  const settings = useOrbitStore((s) => s.historySettings);
  const revision = useOrbitStore((s) => s.historyRevision);
  const enqueueTransfers = useOrbitStore((s) => s.enqueueTransfers);
  const saveHistorySettings = useOrbitStore((s) => s.saveHistorySettings);
  const [entries, setEntries] = useState<HistoryEntry[]>([]);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [filter, setFilter] = useState<'all' | 'problems'>('all');
  const [showSettings, setShowSettings] = useState(false);
  const [reload, setReload] = useState(0);
  const [copied, copy] = useCopy();

  useEffect(() => {
    let cancelled = false;
    storageApi
      .historyList()
      .then((list) => {
        if (cancelled) return;
        setEntries(list);
        setLoadError(null);
      })
      .catch((err) => !cancelled && setLoadError(t('loadFailed', { error: errorMessage(err) })));
    return () => {
      cancelled = true;
    };
  }, [revision, reload, t]);

  const enable = () => {
    saveHistorySettings({ enabled: true, maxEntries: settings?.maxEntries ?? 100 }).catch((err) =>
      setLoadError(t('settings.saveFailed', { error: errorMessage(err) }))
    );
  };

  const retry = (entry: HistoryEntry) => {
    if (!entry.profileId) return;
    void enqueueTransfers(retryRequests(entry), { profileId: entry.profileId });
    onRetried();
  };

  if (showSettings) {
    return (
      <SettingsView
        entryCount={entries.length}
        onDone={() => setShowSettings(false)}
        onCleared={() => setReload((n) => n + 1)}
      />
    );
  }

  const visible = filter === 'problems' ? entries.filter(isProblem) : entries;
  const filterButton = (value: 'all' | 'problems') =>
    `px-2 py-0.5 rounded transition-colors ${
      filter === value ? 'bg-fill-strong text-fg' : 'text-fg-muted hover:text-fg hover:bg-fill-subtle'
    }`;

  return (
    <div className="flex flex-col">
      <div className="px-2 pt-2 flex items-center gap-1 text-[11px]">
        <button type="button" className={filterButton('all')} onClick={() => setFilter('all')}>
          {t('filter.all')}
        </button>
        <button type="button" className={filterButton('problems')} onClick={() => setFilter('problems')}>
          {t('filter.problems')}
        </button>
        <span className="flex-1" />
        {entries.length > 0 && (
          <button
            type="button"
            onClick={() => copy('all', JSON.stringify({ app: `Orbit ${APP_VERSION}`, entries }, null, 2))}
            className="p-1 rounded hover:bg-fill-subtle text-fg-muted hover:text-fg transition-colors"
            title={copied === 'all' ? t('actions.copied') : t('actions.copyAll')}
          >
            {copied === 'all' ? <ClipboardCheck className="w-3.5 h-3.5" /> : <Clipboard className="w-3.5 h-3.5" />}
          </button>
        )}
        <button
          type="button"
          onClick={() => setShowSettings(true)}
          className="p-1 rounded hover:bg-fill-subtle text-fg-muted hover:text-fg transition-colors"
          title={t('actions.settings')}
        >
          <Settings2 className="w-3.5 h-3.5" />
        </button>
      </div>

      <div className="p-2 space-y-1.5">
        {settings?.enabled !== true && (
          <div className="px-2.5 py-2 rounded border border-border-subtle bg-surface-muted/50 flex items-center gap-2 text-xs text-fg-muted">
            <span className="flex-1">{t('disabled')}</span>
            <button
              type="button"
              onClick={enable}
              className="px-2 py-0.5 rounded border border-border-subtle hover:bg-fill-subtle hover:text-fg transition-colors"
            >
              {t('enable')}
            </button>
          </div>
        )}
        {loadError && <div className="px-2.5 text-xs text-red-600 dark:text-red-400">{loadError}</div>}
        {!loadError && visible.length === 0 && (
          <div className="px-2.5 py-3 text-center text-xs text-fg-subtle">
            {filter === 'problems' ? t('emptyProblems') : t('empty')}
          </div>
        )}
        {visible.map((entry) => (
          <EntryRow
            key={entry.id}
            entry={entry}
            onRetry={retry}
            copied={copied === entry.id}
            onCopy={() => copy(entry.id, formatReport(entry, APP_VERSION))}
          />
        ))}
      </div>
    </div>
  );
};
