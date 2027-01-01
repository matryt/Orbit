import React, { useEffect, useRef, useState } from 'react';
import { Trans, useTranslation } from 'react-i18next';
import { open as openFileDialog } from '@tauri-apps/plugin-dialog';
import { X, FolderOpen, Plus, Trash2, RefreshCw, AlertTriangle, CheckCircle2, Loader2, GitBranch } from 'lucide-react';
import { useOrbitFields } from '../../store/useOrbitStore';
import { storageApi } from '../../services/storageApi';
import type { SharedSourcesStatus } from '../../types';
import { errorMessage } from '../../i18n/errors';
import { logger } from '../../lib/logger';

/**
 * Configures the shared profile files (e.g. `orbit-servers.json` in a git repository the user
 * cloned). Orbit only reads them; pulling the repository stays the user's job.
 */
export const SharedSourcesModal: React.FC = () => {
  const { setSharedSourcesModalOpen, refreshProfiles } = useOrbitFields(
    'setSharedSourcesModalOpen',
    'refreshProfiles',
  );
  const { t } = useTranslation('modals');
  const [status, setStatus] = useState<SharedSourcesStatus | null>(null);
  const [newPath, setNewPath] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const dialogRef = useRef<HTMLDivElement>(null);

  const run = async (action: () => Promise<SharedSourcesStatus>) => {
    setBusy(true);
    setError(null);
    try {
      setStatus(await action());
      await refreshProfiles();
    } catch (err: any) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  useEffect(() => {
    run(() => storageApi.getSharedSources());
  }, []);

  // Focus management: move focus inside on open, trap Tab, close on Escape from anywhere, and
  // give focus back to the element that opened the dialog.
  useEffect(() => {
    const opener = document.activeElement as HTMLElement | null;
    const focusables = () =>
      Array.from(
        dialogRef.current?.querySelectorAll<HTMLElement>(
          'button:not([disabled]), input:not([disabled]), [href], [tabindex]:not([tabindex="-1"])'
        ) ?? []
      );
    focusables()[0]?.focus();
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        setSharedSourcesModalOpen(false);
        return;
      }
      if (e.key !== 'Tab') return;
      const items = focusables();
      if (items.length === 0) return;
      const first = items[0];
      const last = items[items.length - 1];
      const inside = dialogRef.current?.contains(document.activeElement);
      if (e.shiftKey && (document.activeElement === first || !inside)) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && (document.activeElement === last || !inside)) {
        e.preventDefault();
        first.focus();
      }
    };
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('keydown', onKeyDown);
      if (opener && document.contains(opener)) opener.focus();
    };
  }, [setSharedSourcesModalOpen]);

  const paths = status?.sources.map((s) => s.path) ?? [];

  const addPath = (path: string) => {
    const trimmed = path.trim();
    // Without a successful read, the saved list is unknown: writing would overwrite it.
    if (!status || !trimmed) return;
    setNewPath('');
    run(() => storageApi.setSharedSources([...paths, trimmed]));
  };

  const handleBrowse = async () => {
    try {
      const selected = await openFileDialog({
        multiple: false,
        directory: false,
        title: t('sharedSources.dialogTitle'),
        filters: [{ name: 'JSON', extensions: ['json'] }],
      });
      if (selected && typeof selected === 'string') addPath(selected);
    } catch (err) {
      logger.warn('Dialog not available in browser mode:', err);
    }
  };

  const close = () => setSharedSourcesModalOpen(false);

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="shared-sources-title"
      className="fixed inset-0 z-50 bg-black/60 backdrop-blur-sm flex items-center justify-center p-4 animate-in fade-in duration-150"
    >
      <div ref={dialogRef} className="w-full max-w-lg bg-surface-elevated border border-border-light rounded-xl shadow-2xl overflow-hidden flex flex-col max-h-[90vh]">
        <div className="h-12 px-5 border-b border-border-subtle flex items-center justify-between bg-surface-muted/60 select-none flex-shrink-0">
          <h2 id="shared-sources-title" className="text-sm font-semibold text-fg flex items-center gap-2">
            <GitBranch className="w-4 h-4 text-indigo-500 dark:text-indigo-400" />
            {t('sharedSources.title')}
          </h2>
          <button
            type="button"
            onClick={close}
            aria-label={t('actions.close')}
            className="p-1.5 rounded-md hover:bg-fill-hover text-fg-muted hover:text-fg transition-colors"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="p-4 space-y-3 overflow-y-auto flex-1 text-xs">
          <p className="text-fg-muted leading-relaxed">
            <Trans t={t} i18nKey="sharedSources.description" components={{ code: <span className="font-mono" /> }} />
          </p>

          <ul className="space-y-1.5">
            {status?.sources.length === 0 && (
              <li className="text-fg-subtle italic">{t('sharedSources.empty')}</li>
            )}
            {status?.sources.map((src) => (
              <li
                key={src.path}
                className="flex items-start gap-2 p-2 rounded-md bg-surface-muted border border-border-subtle"
              >
                {src.error ? (
                  <AlertTriangle className="w-3.5 h-3.5 mt-0.5 flex-shrink-0 text-red-500 dark:text-red-400" />
                ) : (
                  <CheckCircle2 className="w-3.5 h-3.5 mt-0.5 flex-shrink-0 text-emerald-500 dark:text-emerald-400" />
                )}
                <div className="min-w-0 flex-1">
                  <div className="font-mono text-fg-secondary break-all">{src.path}</div>
                  <div className={`text-[11px] mt-0.5 ${src.error ? 'text-red-600 dark:text-red-400' : 'text-fg-subtle'}`}>
                    {src.error
                      ? errorMessage(src.error)
                      : t('sharedSources.profileCount', { count: src.profileCount })}
                  </div>
                </div>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => run(() => storageApi.setSharedSources(paths.filter((p) => p !== src.path)))}
                  title={t('sharedSources.remove')}
                  className="p-1 rounded hover:bg-red-500/10 text-fg-muted hover:text-red-600 dark:hover:text-red-400 disabled:opacity-50"
                >
                  <Trash2 className="w-3.5 h-3.5" />
                </button>
              </li>
            ))}
          </ul>

          <form
            className="flex items-center gap-2"
            onSubmit={(e) => {
              e.preventDefault();
              addPath(newPath);
            }}
          >
            <input
              type="text"
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
              value={newPath}
              onChange={(e) => setNewPath(e.target.value)}
              placeholder="~/repos/infra/orbit-servers.json"
              className="flex-1 bg-surface-muted border border-border-light rounded-md px-3 py-1.5 text-xs text-fg placeholder-fg-subtle focus:outline-none focus:border-indigo-500/50 font-mono"
            />
            <button
              type="button"
              onClick={handleBrowse}
              disabled={busy || !status}
              title={t('actions.browse')}
              className="p-1.5 rounded-md bg-fill-subtle hover:bg-fill-hover border border-border-subtle text-fg-muted hover:text-fg disabled:opacity-50"
            >
              <FolderOpen className="w-3.5 h-3.5" />
            </button>
            <button
              type="submit"
              disabled={busy || !status || !newPath.trim()}
              className="px-2.5 py-1.5 rounded-md bg-indigo-600 hover:bg-indigo-500 text-white font-medium flex items-center gap-1 disabled:opacity-50"
            >
              <Plus className="w-3.5 h-3.5" />
              {t('actions.add', { ns: 'common' })}
            </button>
          </form>

          {error && <p className="text-red-600 dark:text-red-400">{error}</p>}

          {status && status.warnings.length > 0 && (
            <div className="p-2.5 rounded-md bg-amber-500/10 border border-amber-500/25 space-y-1">
              {status.warnings.map((w, idx) => (
                <p key={idx} className="text-[11px] text-amber-700 dark:text-amber-300">
                  {errorMessage(w)}
                </p>
              ))}
            </div>
          )}
        </div>

        <div className="px-4 py-3 border-t border-border-subtle flex items-center justify-between flex-shrink-0">
          <button
            type="button"
            disabled={busy}
            onClick={() => run(() => storageApi.getSharedSources())}
            title={t('sharedSources.reloadTitle')}
            className="px-3 py-1.5 rounded-md text-xs font-medium bg-fill-subtle hover:bg-fill-hover text-fg-secondary border border-border-subtle flex items-center gap-1.5 disabled:opacity-50"
          >
            {busy ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <RefreshCw className="w-3.5 h-3.5" />}
            {t('sharedSources.reload')}
          </button>
          <button
            type="button"
            onClick={close}
            className="px-3 py-1.5 rounded-md text-xs font-medium text-fg-muted hover:text-fg hover:bg-fill-subtle"
          >
            {t('actions.close')}
          </button>
        </div>
      </div>
    </div>
  );
};
