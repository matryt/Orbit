import React from 'react';
import { useTranslation } from 'react-i18next';
import { Loader2, RefreshCw } from 'lucide-react';
import { useOrbitStore } from '../../store/useOrbitStore';
import { APP_VERSION } from '../../version';

/**
 * Installed version and manual update check. The result opens in the update dialog, over the
 * settings: closing them here would drop unsaved input of another section.
 */
export const UpdatesSection: React.FC = () => {
  const { t } = useTranslation();
  const checkForUpdates = useOrbitStore((s) => s.checkForUpdates);
  const isChecking = useOrbitStore((s) => s.isCheckingUpdate);
  const isInstalling = useOrbitStore((s) => s.isInstallingUpdate);
  const currentVersion = useOrbitStore((s) => s.availableUpdate?.current_version) || APP_VERSION;

  return (
    <div className="p-4 flex items-center justify-between gap-3">
      <div>
        <div className="font-medium text-fg">{t('settings.installedVersion')}</div>
        <div className="mt-0.5 font-mono text-fg-muted">v{currentVersion}</div>
      </div>
      <button
        type="button"
        onClick={() => void checkForUpdates(true)}
        disabled={isChecking || isInstalling}
        className="px-3 py-1.5 rounded-md border border-border-light font-medium text-fg-secondary hover:text-fg hover:bg-fill-hover flex items-center gap-1.5 transition-colors disabled:opacity-50"
      >
        {isChecking ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <RefreshCw className="w-3.5 h-3.5" />}
        {t('updates.check')}
      </button>
    </div>
  );
};
