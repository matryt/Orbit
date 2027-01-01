import React, { useEffect, useState } from 'react';
import { Trans, useTranslation } from 'react-i18next';
import { Copy } from 'lucide-react';
import { useOrbitFields } from '../../store/useOrbitStore';
import type { ConflictChoice } from '../../lib/transferConflicts';

export const TransferConflictModal: React.FC = () => {
  const { transferConflict, resolveTransferConflict } = useOrbitFields(
    'transferConflict',
    'resolveTransferConflict',
  );
  const { t } = useTranslation('transfers');
  const [applyToAll, setApplyToAll] = useState(false);

  // Each new prompt starts unchecked.
  useEffect(() => {
    setApplyToAll(false);
  }, [transferConflict]);

  useEffect(() => {
    if (!transferConflict) return;
    // Capture phase on window: runs before every other keydown listener. Stopping propagation
    // keeps background shortcuts (Space = Quick Look, Cmd+B, ...) from firing while the prompt
    // is open, without preventing default actions (Space/Enter on a focused button, Tab).
    const onKeyDown = (e: KeyboardEvent) => {
      e.stopPropagation();
      if (e.key === 'Escape') {
        e.preventDefault();
        resolveTransferConflict(null);
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [transferConflict, resolveTransferConflict]);

  if (!transferConflict) return null;

  const { fileName, direction, destinationDir, otherConflicts } = transferConflict;
  const choose = (choice: ConflictChoice) =>
    resolveTransferConflict({ choice, applyToAll: applyToAll && otherConflicts > 0 });

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/60 backdrop-blur-sm animate-in fade-in duration-150">
      <div
        onClick={(e) => e.stopPropagation()}
        className="w-full max-w-md bg-surface-elevated border border-amber-500/30 rounded-xl shadow-2xl p-5 text-fg-secondary"
      >
        <div className="flex items-center gap-3 mb-3">
          <div className="w-10 h-10 rounded-full bg-amber-500/10 border border-amber-500/20 flex items-center justify-center text-amber-600 dark:text-amber-400 flex-shrink-0">
            <Copy className="w-5 h-5" />
          </div>
          <div className="min-w-0">
            <h3 className="text-sm font-semibold text-fg">{t('conflict.title')}</h3>
            <p className="text-xs text-fg-muted truncate font-mono mt-0.5" title={fileName}>
              {fileName}
            </p>
          </div>
        </div>

        <p className="text-xs text-fg-muted mb-4 bg-fill-subtle p-2.5 rounded-lg border border-border-subtle">
          <Trans
            t={t}
            i18nKey={direction === 'upload' ? 'conflict.existsRemote' : 'conflict.existsLocal'}
            values={{ dir: destinationDir }}
            components={{ path: <span className="font-mono text-fg-secondary break-all" /> }}
          />
        </p>

        {otherConflicts > 0 && (
          <label className="flex items-center gap-2 mb-4 text-xs text-fg-secondary cursor-pointer select-none">
            <input
              type="checkbox"
              checked={applyToAll}
              onChange={(e) => setApplyToAll(e.target.checked)}
              className="accent-amber-500"
            />
            {t('conflict.applyToAll', { count: otherConflicts })}
          </label>
        )}

        <div className="flex items-center justify-between gap-2">
          <button
            type="button"
            onClick={() => resolveTransferConflict(null)}
            className="px-3 py-1.5 rounded-md hover:bg-fill-hover text-xs text-fg-muted hover:text-fg transition-colors"
            title={t('conflict.cancelAllTitle')}
          >
            {t('conflict.cancelAll')}
          </button>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => choose('skip')}
              className="px-3 py-1.5 rounded-md bg-fill-subtle hover:bg-fill-hover border border-border-subtle text-xs text-fg-secondary transition-colors"
            >
              {t('conflict.skip')}
            </button>
            <button
              type="button"
              onClick={() => choose('keepBoth')}
              className="px-3 py-1.5 rounded-md bg-fill-subtle hover:bg-fill-hover border border-border-subtle text-xs text-fg-secondary transition-colors"
            >
              {t('conflict.keepBoth')}
            </button>
            <button
              type="button"
              onClick={() => choose('replace')}
              className="px-3.5 py-1.5 rounded-md bg-amber-600 hover:bg-amber-500 text-white text-xs font-medium transition-colors shadow-sm shadow-amber-500/20 dark:shadow-amber-900/50"
            >
              {t('conflict.replace')}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
