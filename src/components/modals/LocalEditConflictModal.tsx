import React, { useEffect } from 'react';
import { useTranslation } from 'react-i18next';
import { GitCompare } from 'lucide-react';
import { useOrbitFields } from '../../store/useOrbitStore';
import { pendingConflict } from '../../lib/localEdits';
import { errorMessage } from '../../i18n/errors';

/** Asks what to do when a locally edited file also changed on the server. */
export const LocalEditConflictModal: React.FC = () => {
  const { localEdits, dismissedLocalEditConflicts, resolveLocalEdit, dismissLocalEditConflict, profiles } = useOrbitFields(
    'localEdits',
    'dismissedLocalEditConflicts',
    'resolveLocalEdit',
    'dismissLocalEditConflict',
    'profiles',
  );
  const { t } = useTranslation('transfers');
  const conflict = pendingConflict(localEdits, dismissedLocalEditConflicts);

  useEffect(() => {
    if (!conflict) return;
    // Capture phase: keeps background shortcuts from firing while the prompt is open.
    const onKeyDown = (e: KeyboardEvent) => {
      e.stopPropagation();
      if (e.key === 'Escape') {
        e.preventDefault();
        dismissLocalEditConflict(conflict.id);
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [conflict, dismissLocalEditConflict]);

  if (!conflict) return null;

  const profileName = profiles.find((p) => p.id === conflict.profile_id)?.name;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/60 backdrop-blur-sm animate-in fade-in duration-150">
      <div
        onClick={(e) => e.stopPropagation()}
        className="w-full max-w-md bg-surface-elevated border border-amber-500/30 rounded-xl shadow-2xl p-5 text-fg-secondary"
      >
        <div className="flex items-center gap-3 mb-3">
          <div className="w-10 h-10 rounded-full bg-amber-500/10 border border-amber-500/20 flex items-center justify-center text-amber-600 dark:text-amber-400 flex-shrink-0">
            <GitCompare className="w-5 h-5" />
          </div>
          <div className="min-w-0">
            <h3 className="text-sm font-semibold text-fg">{t('localEdit.conflict.title')}</h3>
            <p className="text-xs text-fg-muted truncate font-mono mt-0.5" title={conflict.remote_path}>
              {profileName
                ? t('localEdit.location', { profile: profileName, path: conflict.remote_path })
                : conflict.remote_path}
            </p>
          </div>
        </div>

        <p className="text-xs text-fg-muted mb-4 bg-fill-subtle p-2.5 rounded-lg border border-border-subtle">
          {errorMessage(conflict.message, t('localEdit.conflict.defaultReason'))} {t('localEdit.conflict.notSent')}
        </p>

        <div className="flex items-center justify-between gap-2">
          <button
            type="button"
            onClick={() => dismissLocalEditConflict(conflict.id)}
            className="px-3 py-1.5 rounded-md hover:bg-fill-hover text-xs text-fg-muted hover:text-fg transition-colors"
            title={t('localEdit.conflict.laterTitle')}
          >
            {t('localEdit.conflict.later')}
          </button>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => resolveLocalEdit(conflict.id, 'reload')}
              className="px-3 py-1.5 rounded-md bg-fill-subtle hover:bg-fill-hover border border-border-subtle text-xs text-fg-secondary transition-colors"
              title={t('localEdit.conflict.reloadTitle')}
            >
              {t('localEdit.conflict.reload')}
            </button>
            <button
              type="button"
              onClick={() => resolveLocalEdit(conflict.id, 'overwrite')}
              className="px-3.5 py-1.5 rounded-md bg-amber-600 hover:bg-amber-500 text-white text-xs font-medium transition-colors shadow-sm shadow-amber-500/20 dark:shadow-amber-900/50"
              title={t('localEdit.conflict.overwriteTitle')}
            >
              {t('localEdit.conflict.overwrite')}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
