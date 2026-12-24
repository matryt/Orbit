import React, { useState } from 'react';
import { ArrowLeftRight, X } from 'lucide-react';
import { useTranslation } from 'react-i18next';

interface K8sPortForwardModalProps {
  /** Name of the pod shown in the title. */
  podName: string;
  onCancel: () => void;
  onSubmit: (localPort: number, remotePort: number) => void;
}

/** Parses a TCP port typed by the user (1-65535), or returns null. */
export function parsePort(value: string): number | null {
  if (!/^\d{1,5}$/.test(value.trim())) return null;
  const port = Number(value.trim());
  return port >= 1 && port <= 65535 ? port : null;
}

/** Asks for the ports of a `kubectl port-forward`, run afterwards in an external terminal. */
export function K8sPortForwardModal({ podName, onCancel, onSubmit }: K8sPortForwardModalProps) {
  const { t } = useTranslation('explorer');
  const [remotePort, setRemotePort] = useState('');
  const [localPort, setLocalPort] = useState('');

  const remote = parsePort(remotePort);
  // The local port defaults to the remote one.
  const local = localPort.trim() ? parsePort(localPort) : remote;
  const valid = remote !== null && local !== null;

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (remote !== null && local !== null) onSubmit(local, remote);
  };

  const inputClass =
    'w-full px-3 py-1.5 rounded-lg bg-surface-muted border border-border-light text-xs text-fg placeholder-fg-subtle focus:outline-none focus:border-indigo-500 focus:ring-1 focus:ring-indigo-500 font-mono';

  return (
    // Keys typed here must not reach the explorer it is rendered in (Enter, Backspace, Ctrl+V).
    <div
      onKeyDown={(e) => e.stopPropagation()}
      className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/60 backdrop-blur-sm animate-in fade-in duration-150"
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="w-full max-w-sm bg-surface-elevated border border-border-light rounded-xl shadow-2xl p-5 text-fg-secondary"
      >
        <div className="flex items-center justify-between mb-3">
          <div className="flex items-center gap-2">
            <div className="w-8 h-8 rounded-lg bg-indigo-500/10 border border-indigo-500/20 flex items-center justify-center text-indigo-500 dark:text-indigo-400">
              <ArrowLeftRight className="w-4 h-4" />
            </div>
            <div>
              <h3 className="text-sm font-semibold text-fg">{t('k8s.portForward.title')}</h3>
              <p className="text-[11px] text-fg-muted truncate max-w-[220px]">{podName}</p>
            </div>
          </div>
          <button
            type="button"
            onClick={onCancel}
            className="p-1 rounded text-fg-subtle hover:text-fg transition-colors"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <form onSubmit={handleSubmit}>
          <div className="grid grid-cols-2 gap-3 mb-2">
            <div>
              <label className="block text-xs font-medium text-fg-muted mb-1.5">
                {t('k8s.portForward.remotePort')}
              </label>
              <input
                type="text"
                inputMode="numeric"
                autoFocus
                value={remotePort}
                onChange={(e) => setRemotePort(e.target.value)}
                placeholder="8080"
                className={inputClass}
              />
            </div>
            <div>
              <label className="block text-xs font-medium text-fg-muted mb-1.5">
                {t('k8s.portForward.localPort')}
              </label>
              <input
                type="text"
                inputMode="numeric"
                value={localPort}
                onChange={(e) => setLocalPort(e.target.value)}
                placeholder={remote !== null ? String(remote) : '8080'}
                className={inputClass}
              />
            </div>
          </div>
          <p className="text-[11px] text-fg-subtle mb-4">
            {valid
              ? t('k8s.portForward.hint', { local, remote })
              : t('k8s.portForward.invalid')}
          </p>

          <div className="flex items-center justify-end gap-2">
            <button
              type="button"
              onClick={onCancel}
              className="px-3 py-1.5 rounded-md hover:bg-fill-hover text-xs text-fg-muted hover:text-fg transition-colors"
            >
              {t('actions.cancel', { ns: 'common' })}
            </button>
            <button
              type="submit"
              disabled={!valid}
              className="px-3 py-1.5 rounded-md bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-medium transition-colors disabled:opacity-50"
            >
              {t('k8s.portForward.submit')}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
