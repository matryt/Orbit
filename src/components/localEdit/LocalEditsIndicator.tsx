import React, { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { CloudAlert, CloudCheck, CloudUpload, FilePen, Loader2, RotateCw, X } from 'lucide-react';
import { useOrbitFields, useOrbitStore } from '../../store/useOrbitStore';
import { unsyncedLocalEdits } from '../../lib/localEdits';
import type { LocalEditInfo } from '../../types';
import { formatDate } from '../../lib/utils';
import { ask } from '@tauri-apps/plugin-dialog';
import { errorMessage } from '../../i18n/errors';

function StatusIcon({ status }: { status: LocalEditInfo['status'] }) {
  switch (status) {
    case 'synced':
      return <CloudCheck className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400" />;
    case 'uploading':
      return <Loader2 className="w-3.5 h-3.5 text-sky-600 dark:text-sky-400 animate-spin" />;
    case 'conflict':
      return <CloudAlert className="w-3.5 h-3.5 text-amber-600 dark:text-amber-400" />;
    case 'error':
      return <CloudAlert className="w-3.5 h-3.5 text-red-600 dark:text-red-400" />;
  }
}

/** Header pill listing the files opened in a local editor. */
export const LocalEditsIndicator: React.FC = () => {
  const {
    localEdits,
    profiles,
    openLocalEdit,
    resolveLocalEdit,
    closeLocalEdit,
    activeProfileId,
  } = useOrbitFields(
    'localEdits',
    'profiles',
    'openLocalEdit',
    'resolveLocalEdit',
    'closeLocalEdit',
    'activeProfileId',
  );
  const locale = useOrbitStore((s) => s.resolvedLanguage);
  const { t } = useTranslation('transfers');
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onClick = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    };
    window.addEventListener('mousedown', onClick);
    return () => window.removeEventListener('mousedown', onClick);
  }, [open]);

  if (localEdits.length === 0) return null;

  const problems = unsyncedLocalEdits(localEdits).filter((e) => e.status !== 'uploading').length;
  const uploading = localEdits.some((e) => e.status === 'uploading');
  const pillClass = problems > 0
    ? 'bg-amber-500/15 border-amber-500/30 text-amber-700 dark:text-amber-300'
    : 'bg-emerald-500/10 border-emerald-500/25 dark:border-emerald-500/20 text-emerald-700 dark:text-emerald-300';

  return (
    <div ref={ref} className="relative">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className={`flex items-center gap-1 px-2 py-0.5 rounded-full border text-[11px] font-medium transition-colors hover:brightness-95 dark:hover:brightness-125 ${pillClass}`}
        title={t('localEdit.pillTitle')}
      >
        {uploading ? <CloudUpload className="w-3 h-3 animate-pulse" /> : <FilePen className="w-3 h-3" />}
        <span className="font-mono">{localEdits.length}</span>
      </button>

      {open && (
        <div className="absolute right-0 top-full mt-1.5 z-50 w-80 bg-surface-elevated/95 backdrop-blur-xl border border-border-light rounded-lg shadow-2xl py-1 text-xs text-fg-secondary">
          <div className="px-3 py-1.5 text-[10px] uppercase tracking-wide text-fg-subtle">
            {t('localEdit.menuHeader')}
          </div>
          {localEdits.map((edit) => {
            const profileName = profiles.find((p) => p.id === edit.profile_id)?.name ?? edit.profile_id;
            const canReopen = edit.profile_id === activeProfileId;
            const location = t('localEdit.location', { profile: profileName, path: edit.remote_path });
            return (
              <div key={edit.id} className="px-3 py-2 border-t border-border-subtle">
                <div className="flex items-center gap-2 min-w-0">
                  <StatusIcon status={edit.status} />
                  <span className="truncate font-medium text-fg" title={edit.remote_path}>
                    {edit.file_name}
                  </span>
                  <span className="ml-auto text-[10px] text-fg-subtle flex-shrink-0">{t(`localEdit.status.${edit.status}`)}</span>
                </div>
                <div className="mt-0.5 text-[10px] text-fg-subtle truncate font-mono" title={location}>
                  {location}
                </div>
                {edit.message && (
                  <div className={`mt-1 text-[11px] ${edit.status === 'synced' ? 'text-fg-muted' : 'text-amber-700 dark:text-amber-300'}`}>
                    {errorMessage(edit.message)}
                  </div>
                )}
                {edit.last_synced_at && edit.status === 'synced' && !edit.message && (
                  <div className="mt-0.5 text-[10px] text-fg-subtle">
                    {t('localEdit.lastSync', { date: formatDate(edit.last_synced_at, undefined, locale) })}
                  </div>
                )}
                <div className="mt-1.5 flex items-center gap-1.5">
                  {canReopen && (
                    <button
                      type="button"
                      onClick={() => openLocalEdit(edit.remote_path)}
                      className="flex items-center gap-1 px-2 py-0.5 rounded bg-fill-subtle hover:bg-fill-hover transition-colors"
                    >
                      <FilePen className="w-3 h-3" /> {t('localEdit.reopen')}
                    </button>
                  )}
                  {edit.status === 'error' && (
                    <button
                      type="button"
                      onClick={() => resolveLocalEdit(edit.id, 'retry')}
                      className="flex items-center gap-1 px-2 py-0.5 rounded bg-fill-subtle hover:bg-fill-hover transition-colors"
                    >
                      <RotateCw className="w-3 h-3" /> {t('localEdit.retry')}
                    </button>
                  )}
                  {edit.status === 'conflict' && (
                    <>
                      <button
                        type="button"
                        onClick={() => resolveLocalEdit(edit.id, 'reload')}
                        className="px-2 py-0.5 rounded bg-fill-subtle hover:bg-fill-hover transition-colors"
                      >
                        {t('localEdit.reload')}
                      </button>
                      <button
                        type="button"
                        onClick={() => resolveLocalEdit(edit.id, 'overwrite')}
                        className="px-2 py-0.5 rounded bg-amber-600/90 hover:bg-amber-500 text-white transition-colors"
                      >
                        {t('localEdit.overwrite')}
                      </button>
                    </>
                  )}
                  <button
                    type="button"
                    onClick={async () => {
                      if (
                        edit.status !== 'synced' &&
                        !(await ask(t('localEdit.finishConfirm.message'), {
                          title: t('localEdit.finishConfirm.title'),
                          kind: 'warning',
                          okLabel: t('localEdit.finishConfirm.ok'),
                          cancelLabel: t('localEdit.finishConfirm.cancel'),
                        }))
                      ) {
                        return;
                      }
                      closeLocalEdit(edit.id);
                    }}
                    className="ml-auto flex items-center gap-1 px-2 py-0.5 rounded hover:bg-fill-hover text-fg-muted hover:text-fg transition-colors"
                    title={t('localEdit.finishTitle')}
                  >
                    <X className="w-3 h-3" /> {t('localEdit.finish')}
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
};
