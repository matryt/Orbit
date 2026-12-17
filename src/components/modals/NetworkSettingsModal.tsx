import React, { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { X, Globe, Loader2, Eye, EyeOff, CheckCircle2 } from 'lucide-react';
import { useOrbitStore } from '../../store/useOrbitStore';
import { storageApi } from '../../services/storageApi';
import { errorMessage } from '../../i18n/errors';
import { parsePortInput, resolvePort } from '../../lib/portUtils';
import type { NetworkSettings, ProxyType } from '../../types';

const DEFAULT_PORTS: Record<ProxyType, number> = { http: 8080, socks5: 1080 };

const inputClass =
  'w-full bg-surface-muted border border-border-light rounded-md px-3 py-1.5 text-xs text-fg placeholder-fg-subtle focus:outline-none focus:border-indigo-500/50 disabled:opacity-50';

/**
 * Global network settings: one proxy for the update check / download and, optionally, for the
 * connections that have no proxy of their own. The password is kept in the OS keychain.
 */
export const NetworkSettingsModal: React.FC = () => {
  const { t } = useTranslation();
  const setOpen = useOrbitStore((s) => s.setNetworkSettingsModalOpen);
  const dialogRef = useRef<HTMLFormElement>(null);

  const [loaded, setLoaded] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);

  const [enabled, setEnabled] = useState(false);
  const [proxyType, setProxyType] = useState<ProxyType>('http');
  const [host, setHost] = useState('');
  const [port, setPort] = useState<number | ''>('');
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [hasStoredPassword, setHasStoredPassword] = useState(false);
  const [forgetPassword, setForgetPassword] = useState(false);
  const [useForUpdates, setUseForUpdates] = useState(true);
  const [useForConnections, setUseForConnections] = useState(false);
  const [bypass, setBypass] = useState('');

  const apply = (settings: NetworkSettings, hasPassword: boolean) => {
    const type = settings.proxy.proxyType === 'socks5' ? 'socks5' : 'http';
    setEnabled(settings.proxy.enabled);
    setProxyType(type);
    setHost(settings.proxy.host ?? '');
    setPort(settings.proxy.port ?? '');
    setUsername(settings.proxy.username ?? '');
    setPassword('');
    setHasStoredPassword(hasPassword);
    setForgetPassword(false);
    setUseForUpdates(settings.useForUpdates);
    setUseForConnections(settings.useForConnections);
    setBypass(settings.bypass.join('\n'));
  };

  useEffect(() => {
    let cancelled = false;
    storageApi
      .networkGetSettings()
      .then((state) => {
        if (cancelled) return;
        apply(state.settings, state.hasPassword);
        setLoaded(true);
      })
      .catch((err: unknown) => {
        if (!cancelled) setError(t('network.loadFailed', { error: errorMessage(err) }));
      });
    return () => {
      cancelled = true;
    };
  }, [t]);

  // Focus management: focus inside on open, trap Tab, close on Escape, restore focus on close.
  useEffect(() => {
    const opener = document.activeElement as HTMLElement | null;
    const focusables = () =>
      Array.from(
        dialogRef.current?.querySelectorAll<HTMLElement>(
          'button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'
        ) ?? []
      );
    focusables()[0]?.focus();
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        setOpen(false);
        return;
      }
      if (e.key !== 'Tab') return;
      const items = focusables();
      if (items.length === 0) return;
      const first = items[0];
      const last = items[items.length - 1];
      const inside = dialogRef.current?.contains(document.activeElement);
      if (e.shiftKey && (document.activeElement === first || !inside)) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && (document.activeElement === last || !inside)) {
        e.preventDefault();
        first.focus();
      }
    };
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('keydown', onKeyDown);
      if (opener && document.contains(opener)) opener.focus();
    };
  }, [setOpen]);

  const close = () => setOpen(false);

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!loaded || busy) return;
    setSaved(false);
    if (enabled && !host.trim()) {
      setError(t('network.hostRequired'));
      return;
    }
    const settings: NetworkSettings = {
      proxy: {
        enabled,
        proxyType,
        host: host.trim() || undefined,
        port: port === '' ? undefined : resolvePort(port, DEFAULT_PORTS[proxyType]),
        username: username.trim() || undefined,
      },
      useForUpdates,
      useForConnections,
      bypass: bypass
        .split(/[\n,]/)
        .map((entry) => entry.trim())
        .filter(Boolean),
    };
    // undefined keeps the stored password, '' deletes it.
    const passwordChange = password !== '' ? password : forgetPassword ? '' : undefined;
    setBusy(true);
    setError(null);
    try {
      const state = await storageApi.networkSetSettings(settings, passwordChange);
      apply(state.settings, state.hasPassword);
      setSaved(true);
    } catch (err: unknown) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const fieldsDisabled = !loaded || busy || !enabled;

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="network-settings-title"
      className="fixed inset-0 z-50 bg-black/60 backdrop-blur-sm flex items-center justify-center p-4 animate-in fade-in duration-150"
    >
      <form
        ref={dialogRef}
        onSubmit={handleSave}
        className="w-full max-w-lg bg-surface-elevated border border-border-light rounded-xl shadow-2xl overflow-hidden flex flex-col max-h-[90vh]"
      >
        <div className="h-12 px-5 border-b border-border-subtle flex items-center justify-between bg-surface-muted/60 select-none flex-shrink-0">
          <h2 id="network-settings-title" className="text-sm font-semibold text-fg flex items-center gap-2">
            <Globe className="w-4 h-4 text-indigo-500 dark:text-indigo-400" />
            {t('network.title')}
          </h2>
          <button
            type="button"
            onClick={close}
            aria-label={t('network.close')}
            className="p-1.5 rounded-md hover:bg-fill-hover text-fg-muted hover:text-fg transition-colors"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="p-4 space-y-4 overflow-y-auto flex-1 text-xs">
          <p className="text-fg-muted leading-relaxed">{t('network.intro')}</p>

          <label className="flex items-center gap-2 font-medium text-fg cursor-pointer">
            <input
              type="checkbox"
              checked={enabled}
              disabled={!loaded || busy}
              onChange={(e) => setEnabled(e.target.checked)}
              className="accent-indigo-500"
            />
            {t('network.enable')}
          </label>

          <div className="grid grid-cols-[7rem_1fr_6rem] gap-2">
            <label className="space-y-1">
              <span className="text-fg-muted">{t('network.type')}</span>
              <select
                value={proxyType}
                disabled={fieldsDisabled}
                onChange={(e) => setProxyType(e.target.value as ProxyType)}
                className={inputClass}
              >
                <option value="http">HTTP</option>
                <option value="socks5">SOCKS5</option>
              </select>
            </label>
            <label className="space-y-1">
              <span className="text-fg-muted">{t('network.host')}</span>
              <input
                type="text"
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck={false}
                value={host}
                disabled={fieldsDisabled}
                onChange={(e) => setHost(e.target.value)}
                placeholder="proxy.example.com"
                className={`${inputClass} font-mono`}
              />
            </label>
            <label className="space-y-1">
              <span className="text-fg-muted">{t('network.port')}</span>
              <input
                type="text"
                inputMode="numeric"
                value={port}
                disabled={fieldsDisabled}
                onChange={(e) => setPort(parsePortInput(e.target.value))}
                placeholder={String(DEFAULT_PORTS[proxyType])}
                className={`${inputClass} font-mono`}
              />
            </label>
          </div>

          <div className="grid grid-cols-2 gap-2">
            <label className="space-y-1">
              <span className="text-fg-muted">{t('network.username')}</span>
              <input
                type="text"
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck={false}
                autoComplete="off"
                value={username}
                disabled={fieldsDisabled}
                onChange={(e) => setUsername(e.target.value)}
                className={inputClass}
              />
            </label>
            <label className="space-y-1">
              <span className="text-fg-muted">{t('network.password')}</span>
              <div className="relative">
                <input
                  type={showPassword ? 'text' : 'password'}
                  autoComplete="new-password"
                  value={password}
                  disabled={fieldsDisabled || !username.trim()}
                  onChange={(e) => {
                    setPassword(e.target.value);
                    setForgetPassword(false);
                  }}
                  placeholder={hasStoredPassword && !forgetPassword ? '••••••••' : ''}
                  className={`${inputClass} pr-8`}
                />
                <button
                  type="button"
                  onClick={() => setShowPassword((v) => !v)}
                  disabled={fieldsDisabled || !username.trim()}
                  aria-label={showPassword ? t('network.hidePassword') : t('network.showPassword')}
                  className="absolute right-1.5 top-1/2 -translate-y-1/2 p-1 text-fg-muted hover:text-fg disabled:opacity-50"
                >
                  {showPassword ? <EyeOff className="w-3.5 h-3.5" /> : <Eye className="w-3.5 h-3.5" />}
                </button>
              </div>
            </label>
          </div>
          {hasStoredPassword && !forgetPassword && !password && username.trim() && (
            <p className="text-[11px] text-fg-subtle flex items-center gap-2">
              {t('network.passwordStored')}
              <button
                type="button"
                disabled={fieldsDisabled}
                onClick={() => setForgetPassword(true)}
                className="text-red-600 dark:text-red-400 hover:underline disabled:opacity-50"
              >
                {t('network.forgetPassword')}
              </button>
            </p>
          )}

          <fieldset className="space-y-1.5">
            <legend className="text-fg-muted mb-1">{t('network.useFor')}</legend>
            <label className="flex items-center gap-2 text-fg-secondary cursor-pointer">
              <input
                type="checkbox"
                checked={useForUpdates}
                disabled={fieldsDisabled}
                onChange={(e) => setUseForUpdates(e.target.checked)}
                className="accent-indigo-500"
              />
              {t('network.useForUpdates')}
            </label>
            <label className="flex items-center gap-2 text-fg-secondary cursor-pointer">
              <input
                type="checkbox"
                checked={useForConnections}
                disabled={fieldsDisabled}
                onChange={(e) => setUseForConnections(e.target.checked)}
                className="accent-indigo-500"
              />
              {t('network.useForConnections')}
            </label>
            <p className="text-[11px] text-fg-subtle pl-5">{t('network.connectionsHint')}</p>
          </fieldset>

          {useForConnections && (
            <label className="block space-y-1">
              <span className="text-fg-muted">{t('network.bypass')}</span>
              <textarea
                rows={3}
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck={false}
                value={bypass}
                disabled={fieldsDisabled}
                onChange={(e) => setBypass(e.target.value)}
                placeholder={'localhost\n.intranet.example.com'}
                className={`${inputClass} font-mono resize-y`}
              />
              <span className="block text-[11px] text-fg-subtle">{t('network.bypassHint')}</span>
            </label>
          )}

          {error && <p className="text-red-600 dark:text-red-400">{error}</p>}
          {saved && !error && (
            <p className="text-emerald-600 dark:text-emerald-400 flex items-center gap-1.5">
              <CheckCircle2 className="w-3.5 h-3.5" />
              {t('network.saved')}
            </p>
          )}
        </div>

        <div className="px-4 py-3 border-t border-border-subtle flex items-center justify-end gap-2 flex-shrink-0">
          <button
            type="button"
            onClick={close}
            className="px-3 py-1.5 rounded-md text-xs font-medium text-fg-muted hover:text-fg hover:bg-fill-subtle"
          >
            {t('network.close')}
          </button>
          <button
            type="submit"
            disabled={!loaded || busy}
            className="px-3 py-1.5 rounded-md text-xs font-medium bg-indigo-600 hover:bg-indigo-500 text-white flex items-center gap-1.5 disabled:opacity-50"
          >
            {busy && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
            {t('network.save')}
          </button>
        </div>
      </form>
    </div>
  );
};
