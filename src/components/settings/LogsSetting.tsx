import React, { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { FolderOpen } from 'lucide-react';
import { isTauri, storageApi } from '../../services/storageApi';
import { errorMessage } from '../../i18n/errors';
import { logger } from '../../lib/logger';

/** Gives access to the log files, to attach them to a bug report. */
export const LogsSetting: React.FC = () => {
  const { t } = useTranslation();
  const [error, setError] = useState<string | null>(null);
  const [exposed, setExposed] = useState(false);

  useEffect(() => {
    let cancelled = false;
    storageApi
      .logsDirIsPrivate()
      .then((isPrivate) => {
        if (!cancelled) setExposed(!isPrivate);
      })
      .catch((err: unknown) => logger.warn('Failed to check the log directory:', err));
    return () => {
      cancelled = true;
    };
  }, []);

  const open = async () => {
    setError(null);
    try {
      await storageApi.openLogsDir();
    } catch (err: unknown) {
      setError(errorMessage(err));
    }
  };

  return (
    <div className="space-y-2">
      <span className="block font-medium text-fg">{t('logs.label')}</span>
      <button
        type="button"
        onClick={() => void open()}
        disabled={!isTauri()}
        className="px-3 py-1.5 rounded-md border border-border-light font-medium text-fg-secondary hover:text-fg hover:bg-fill-hover flex items-center gap-1.5 transition-colors disabled:opacity-50"
      >
        <FolderOpen className="w-3.5 h-3.5" />
        {t('logs.open')}
      </button>
      <p className="text-[11px] text-fg-subtle leading-relaxed">{t('logs.hint')}</p>
      {exposed && <p className="text-amber-600 dark:text-amber-400">{t('logs.exposed')}</p>}
      {error && (
        <p role="alert" className="text-red-600 dark:text-red-400">
          {error}
        </p>
      )}
    </div>
  );
};
