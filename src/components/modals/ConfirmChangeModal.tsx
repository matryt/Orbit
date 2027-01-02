import React, { useEffect } from 'react';
import { useTranslation } from 'react-i18next';
import { ShieldAlert } from 'lucide-react';
import { useOrbitFields } from '../../store/useOrbitStore';
import { ProfileReminder } from '../profiles/ProfileLabel';

/** Asks before changing files on a connection that has `confirmChanges`. */
export const ConfirmChangeModal: React.FC = () => {
  const { changePrompts, resolveChangePrompt, profiles } = useOrbitFields(
    'changePrompts',
    'resolveChangePrompt',
    'profiles',
  );
  const { t } = useTranslation('explorer');
  const prompt = changePrompts[0];

  useEffect(() => {
    if (!prompt) return;
    // Capture phase: keeps background shortcuts from firing while the prompt is open.
    const onKeyDown = (e: KeyboardEvent) => {
      e.stopPropagation();
      if (e.key === 'Escape') {
        e.preventDefault();
        resolveChangePrompt(prompt.id, false);
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [prompt, resolveChangePrompt]);

  if (!prompt) return null;

  const { id, action, name, count, destination } = prompt;
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/60 backdrop-blur-sm animate-in fade-in duration-150">
      <div
        role="alertdialog"
        aria-modal="true"
        aria-labelledby="confirm-change-title"
        className="w-full max-w-md bg-surface-elevated border border-amber-500/30 rounded-xl shadow-2xl p-5 text-fg-secondary"
      >
        <div className="flex items-center gap-3 mb-3">
          <div className="w-10 h-10 rounded-full bg-amber-500/10 border border-amber-500/20 flex items-center justify-center text-amber-600 dark:text-amber-400 flex-shrink-0">
            <ShieldAlert className="w-5 h-5" />
          </div>
          <h3 id="confirm-change-title" className="min-w-0 break-words text-sm font-semibold text-fg">
            {count === 1 ? t(`confirmChange.${action}.one`, { name }) : t(`confirmChange.${action}.many`, { n: count })}
          </h3>
        </div>

        <ProfileReminder profile={profiles.find((p) => p.id === prompt.profileId)} />
        <p className="text-xs text-fg-muted mb-4 bg-fill-subtle p-2.5 rounded-lg border border-border-subtle">
          <span className="font-mono text-fg-secondary break-all">{destination}</span>
          {action === 'edit' && <span className="block mt-1.5">{t('confirmChange.edit.hint')}</span>}
        </p>

        <div className="flex items-center justify-end gap-2">
          <button
            // One per prompt, so that a second one takes the focus back.
            key={id}
            type="button"
            autoFocus
            onClick={() => resolveChangePrompt(id, false)}
            className="px-3 py-1.5 rounded-md bg-fill-subtle hover:bg-fill-hover border border-border-subtle text-xs text-fg-secondary transition-colors"
          >
            {t('actions.cancel', { ns: 'common' })}
          </button>
          <button
            type="button"
            onClick={() => resolveChangePrompt(id, true)}
            className="px-3.5 py-1.5 rounded-md bg-amber-600 hover:bg-amber-500 text-white text-xs font-medium transition-colors"
          >
            {t(`confirmChange.${action}.submit`)}
          </button>
        </div>
      </div>
    </div>
  );
};
