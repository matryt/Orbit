import React, { useEffect, useId, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { FolderOpen, Loader2 } from 'lucide-react';
import { open as openFileDialog } from '@tauri-apps/plugin-dialog';
import { isTauri, storageApi } from '../../services/storageApi';
import { errorMessage } from '../../i18n/errors';
import { editorName, editorOptions } from '../../lib/editorOptions';
import { IS_MAC, IS_WINDOWS } from '../../lib/platform';
import type { EditorSettingsState } from '../../types';

/** Select value while the saved choice is unknown, so that every real option can be picked. */
const UNKNOWN = '?';

/** Editor used by "Edit locally"; applies immediately, to the next file opened. */
export const EditorSetting: React.FC = () => {
  const { t } = useTranslation();
  const id = useId();
  const [state, setState] = useState<EditorSettingsState | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    storageApi
      .editorGetSettings()
      .then((loaded) => {
        if (!cancelled) setState(loaded);
      })
      .catch((err: unknown) => {
        if (!cancelled) setError(errorMessage(err));
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const run = async (action: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try {
      await action();
    } catch (err: unknown) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const choose = (path: string | null) =>
    run(async () => setState(await storageApi.editorSetSettings(path)));

  const browse = () =>
    run(async () => {
      const extension = IS_MAC ? 'app' : IS_WINDOWS ? 'exe' : null;
      const selected = await openFileDialog({
        multiple: false,
        directory: false,
        title: t('editor.browseTitle'),
        defaultPath: IS_MAC ? '/Applications' : undefined,
        filters: extension ? [{ name: t('editor.applications'), extensions: [extension] }] : undefined,
      });
      if (typeof selected === 'string') setState(await storageApi.editorSetSettings(selected));
    });

  const disabled = !state || busy;

  return (
    <div className="space-y-2">
      <label htmlFor={id} className="block font-medium text-fg">
        {t('editor.label')}
      </label>
      <div className="flex items-center gap-2">
        <select
          id={id}
          value={state?.unreadable ? UNKNOWN : (state?.path ?? '')}
          disabled={disabled}
          aria-describedby={`${id}-hint`}
          onChange={(e) => void choose(e.target.value || null)}
          className="w-56 bg-surface-muted border border-border-light rounded-md px-3 py-1.5 text-fg focus:outline-none focus:border-indigo-500/50 disabled:opacity-50"
        >
          {state?.unreadable && (
            <option value={UNKNOWN} disabled>
              {t('editor.unknown')}
            </option>
          )}
          <option value="">{t('editor.system')}</option>
          {state &&
            editorOptions(state).map(({ name, path }) => (
              <option key={path} value={path}>
                {name}
              </option>
            ))}
        </select>
        <button
          type="button"
          onClick={() => void browse()}
          disabled={disabled || !isTauri()}
          className="px-3 py-1.5 rounded-md border border-border-light font-medium text-fg-secondary hover:text-fg hover:bg-fill-hover flex items-center gap-1.5 transition-colors disabled:opacity-50"
        >
          {busy ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <FolderOpen className="w-3.5 h-3.5" />}
          {t('editor.browse')}
        </button>
      </div>
      {state?.path && (
        <p className="font-mono text-[11px] text-fg-muted break-all">{state.path}</p>
      )}
      <p id={`${id}-hint`} className="text-[11px] text-fg-subtle leading-relaxed">
        {t('editor.hint')}
      </p>
      {state?.path && state.missing && (
        <p className="text-amber-600 dark:text-amber-400">
          {t('editor.missing', { name: editorName(state.path) })}
        </p>
      )}
      {state?.unreadable && (
        <p className="text-amber-600 dark:text-amber-400">{t('editor.unreadable')}</p>
      )}
      {error && (
        <p role="alert" className="text-red-600 dark:text-red-400">
          {error}
        </p>
      )}
    </div>
  );
};
