import React, { useEffect, useState } from 'react';
import { Copy } from 'lucide-react';
import { useOrbitStore } from '../../store/useOrbitStore';
import type { ConflictChoice } from '../../lib/transferConflicts';

export const TransferConflictModal: React.FC = () => {
  const { transferConflict, resolveTransferConflict } = useOrbitStore();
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
            <h3 className="text-sm font-semibold text-fg">Le fichier existe déjà</h3>
            <p className="text-xs text-fg-muted truncate font-mono mt-0.5" title={fileName}>
              {fileName}
            </p>
          </div>
        </div>

        <p className="text-xs text-fg-muted mb-4 bg-fill-subtle p-2.5 rounded-lg border border-border-subtle">
          Un élément portant ce nom existe déjà {direction === 'upload' ? 'sur le serveur' : 'en local'} dans{' '}
          <span className="font-mono text-fg-secondary break-all">{destinationDir}</span>.
        </p>

        {otherConflicts > 0 && (
          <label className="flex items-center gap-2 mb-4 text-xs text-fg-secondary cursor-pointer select-none">
            <input
              type="checkbox"
              checked={applyToAll}
              onChange={(e) => setApplyToAll(e.target.checked)}
              className="accent-amber-500"
            />
            Appliquer aux {otherConflicts} autre{otherConflicts > 1 ? 's' : ''} conflit{otherConflicts > 1 ? 's' : ''}
          </label>
        )}

        <div className="flex items-center justify-between gap-2">
          <button
            type="button"
            onClick={() => resolveTransferConflict(null)}
            className="px-3 py-1.5 rounded-md hover:bg-fill-hover text-xs text-fg-muted hover:text-fg transition-colors"
            title="Annuler tout le lot de transferts (Échap)"
          >
            Tout annuler
          </button>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => choose('skip')}
              className="px-3 py-1.5 rounded-md bg-fill-subtle hover:bg-fill-hover border border-border-subtle text-xs text-fg-secondary transition-colors"
            >
              Ignorer
            </button>
            <button
              type="button"
              onClick={() => choose('keepBoth')}
              className="px-3 py-1.5 rounded-md bg-fill-subtle hover:bg-fill-hover border border-border-subtle text-xs text-fg-secondary transition-colors"
            >
              Garder les deux
            </button>
            <button
              type="button"
              onClick={() => choose('replace')}
              className="px-3.5 py-1.5 rounded-md bg-amber-600 hover:bg-amber-500 text-white text-xs font-medium transition-colors shadow-sm shadow-amber-500/20 dark:shadow-amber-900/50"
            >
              Remplacer
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
