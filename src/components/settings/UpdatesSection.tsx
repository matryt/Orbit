import React from 'react';
import { useTranslation } from 'react-i18next';
import { Loader2, RefreshCw } from 'lucide-react';
import { useOrbitStore } from '../../store/useOrbitStore';
import { APP_VERSION } from '../../version';

/** Installed version and manual update check, whose result opens in the update dialog. */
export const UpdatesSection: React.FC = () => {
  const { t } = useTranslation();
  const checkForUpdates = useOrbitStore((s) => s.checkForUpdates);
  const closeSettings = useOrbitStore((s) => s.closeSettings);
  const isChecking = useOrbitStore((s) => s.isCheckingUpdate);
  const isInstalling = useOrbitStore((s) => s.isInstallingUpdate);
  const currentVersion = useOrbitStore((s) => s.availableUpdate?.current_version) || APP_VERSION;

  const check = async () => {
    await checkForUpdates(true);
    closeSettings();
  };

  return (
    <div className="p-4 flex items-center justify-between gap-3">
      <div>
        <div className="font-medium text-fg">{t('settings.installedVersion')}</div>
        <div className="mt-0.5 font-mono text-fg-muted">v{currentVersion}</div>
      </div>
      <button
        type="button"
        onClick={check}
        disabled={isChecking || isInstalling}
        className="px-3 py-1.5 rounded-md border border-border-light font-medium text-fg-secondary hover:text-fg hover:bg-fill-hover flex items-center gap-1.5 transition-colors disabled:opacity-50"
      >
        {isChecking ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <RefreshCw className="w-3.5 h-3.5" />}
        {t('updates.check')}
      </button>
    </div>
  );
};
