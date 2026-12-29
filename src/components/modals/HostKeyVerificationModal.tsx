import React, { useEffect, useState } from 'react';
import { Trans, useTranslation } from 'react-i18next';
import { listen } from '@tauri-apps/api/event';
import { HostKeyPromptRequest, HostKeyDecision } from '../../types';
import { storageApi, isTauri } from '../../services/storageApi';
import { ShieldCheck, ShieldAlert, Copy, Check, X, AlertTriangle, KeyRound, AlertCircle } from 'lucide-react';
import { errorMessage } from '../../i18n/errors';

export const HostKeyVerificationModal: React.FC = () => {
  const { t } = useTranslation('connection');
  const [prompts, setPrompts] = useState<HostKeyPromptRequest[]>([]);
  const [copied, setCopied] = useState<boolean>(false);
  const [isSubmitting, setIsSubmitting] = useState<boolean>(false);
  const [submitError, setSubmitError] = useState<string | null>(null);

  const currentPrompt = prompts[0] || null;

  useEffect(() => {
    if (!isTauri()) return;

    let isMounted = true;
    let unlistenPrompt: (() => void) | undefined;
    let unlistenExpired: (() => void) | undefined;

    const setup = async () => {
      try {
        const [cleanupPrompt, cleanupExpired] = await Promise.all([
          listen<HostKeyPromptRequest>('ssh:host-key-prompt', (event) => {
            if (!isMounted) return;
            setPrompts((prev) => {
              if (prev.some((p) => p.request_id === event.payload.request_id)) {
                return prev;
              }
              return [...prev, event.payload];
            });
            setCopied(false);
            setSubmitError(null);
          }),
          listen<{ request_id: string }>('ssh:host-key-expired', (event) => {
            if (!isMounted) return;
            setPrompts((prev) => prev.filter((p) => p.request_id !== event.payload.request_id));
          }),
        ]);

        if (!isMounted) {
          cleanupPrompt();
          cleanupExpired();
          return;
        }

        unlistenPrompt = cleanupPrompt;
        unlistenExpired = cleanupExpired;

        // Query pending prompts only after listeners are guaranteed to be registered
        const pending = await storageApi.getPendingHostKeyPrompts();
        if (isMounted && pending && pending.length > 0) {
          setPrompts((prev) => {
            const existingIds = new Set(prev.map((p) => p.request_id));
            const newPrompts = pending.filter((p) => !existingIds.has(p.request_id));
            return [...prev, ...newPrompts];
          });
        }
      } catch (err) {
        console.error('Failed to setup host key prompt listeners:', err);
      }
    };

    setup();

    return () => {
      isMounted = false;
      if (unlistenPrompt) unlistenPrompt();
      if (unlistenExpired) unlistenExpired();
    };
  }, []);

  // Escape key handler to reject the active prompt
  useEffect(() => {
    if (!currentPrompt) return;

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        handleDecision('reject');
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [currentPrompt, isSubmitting]);

  const handleDecision = async (decision: HostKeyDecision) => {
    if (!currentPrompt || isSubmitting) return;
    setIsSubmitting(true);
    setSubmitError(null);

    try {
      // An undelivered decision means the request is already over (answered elsewhere or
      // expired): remove it too, or it would block the queue. The connection reports its failure.
      await storageApi.respondHostKeyPrompt(currentPrompt.request_id, decision);
      setPrompts((prev) => prev.filter((p) => p.request_id !== currentPrompt.request_id));
      setCopied(false);
    } catch (err: any) {
      console.error('Failed to respond to host key prompt:', err);
      setSubmitError(errorMessage(err, t('hostKey.submitFailed')));
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleCopyFingerprint = () => {
    if (!currentPrompt?.fingerprint) return;
    navigator.clipboard.writeText(currentPrompt.fingerprint);
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };

  if (!currentPrompt) return null;

  const isNew = currentPrompt.is_new;

  return (
    <div className="fixed inset-0 z-50 bg-black/75 backdrop-blur-md flex items-center justify-center p-4 sm:p-6 animate-in fade-in duration-150">
      <div
        className={`w-full max-w-xl bg-surface-elevated border rounded-2xl shadow-2xl flex flex-col overflow-hidden max-h-[90vh] ${
          isNew ? 'border-sky-500/30' : 'border-rose-500/40'
        }`}
      >
        {/* Header */}
        <div
          className={`px-6 py-5 border-b flex items-start gap-4 ${
            isNew
              ? 'bg-sky-500/10 dark:bg-sky-950/20 border-sky-500/20'
              : 'bg-rose-500/10 dark:bg-rose-950/30 border-rose-500/20'
          }`}
        >
          <div
            className={`p-3 rounded-xl border flex-shrink-0 ${
              isNew
                ? 'bg-sky-500/10 border-sky-500/30 text-sky-600 dark:text-sky-400'
                : 'bg-rose-500/10 border-rose-500/30 text-rose-600 dark:text-rose-400 animate-pulse'
            }`}
          >
            {isNew ? (
              <ShieldCheck className="w-7 h-7" />
            ) : (
              <ShieldAlert className="w-7 h-7" />
            )}
          </div>

          <div className="flex-1 min-w-0">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2">
                <span
                  className={`text-[11px] font-semibold tracking-wider uppercase px-2 py-0.5 rounded-full border ${
                    isNew
                      ? 'bg-sky-500/10 text-sky-700 dark:text-sky-400 border-sky-500/30'
                      : 'bg-rose-500/10 text-rose-700 dark:text-rose-400 border-rose-500/30'
                  }`}
                >
                  {isNew ? t('hostKey.badgeNew') : t('hostKey.badgeChanged')}
                </span>
                {prompts.length > 1 && (
                  <span className="text-[10px] font-mono px-2 py-0.5 rounded-full bg-fill-hover text-fg-secondary">
                    {t('hostKey.queuePosition', { current: 1, total: prompts.length })}
                  </span>
                )}
              </div>
              <button
                disabled={isSubmitting}
                onClick={() => handleDecision('reject')}
                className="p-1 rounded-md text-fg-muted hover:text-fg hover:bg-fill-hover transition-colors"
                title={t('hostKey.rejectAndClose')}
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <h3 className="text-base font-semibold text-fg mt-1.5 leading-snug">
              {isNew ? t('hostKey.titleNew') : t('hostKey.titleChanged')}
            </h3>

            <p className="text-xs text-fg-muted mt-1 leading-relaxed">
              {isNew
                ? t('hostKey.descriptionNew')
                : t('hostKey.descriptionChanged', {
                    line: currentPrompt.changed_line ?? t('hostKey.unknownLine'),
                  })}
            </p>
          </div>
        </div>

        {/* Server & Fingerprint Card */}
        <div className="p-6 space-y-4 overflow-y-auto">
          {submitError && (
            <div className="flex items-center gap-2 p-3 bg-rose-500/10 dark:bg-rose-950/40 border border-rose-500/30 rounded-xl text-xs text-rose-700 dark:text-rose-300">
              <AlertCircle className="w-4 h-4 text-rose-600 dark:text-rose-400 flex-shrink-0" />
              <p className="flex-1">{submitError}</p>
            </div>
          )}

          <div className="bg-surface-inset border border-border-subtle rounded-xl p-4 space-y-3 font-mono text-xs">
            <div className="flex items-center justify-between pb-2.5 border-b border-border-subtle">
              <span className="text-fg-subtle font-sans font-medium text-[11px]">{t('hostKey.remoteServer')}</span>
              <span className="text-fg-secondary font-semibold font-mono">
                {currentPrompt.host}:{currentPrompt.port}
              </span>
            </div>

            <div className="flex items-center justify-between pb-2.5 border-b border-border-subtle">
              <span className="text-fg-subtle font-sans font-medium text-[11px]">{t('hostKey.keyAlgorithm')}</span>
              <span className="text-sky-600 dark:text-sky-400 font-mono font-medium flex items-center gap-1.5">
                <KeyRound className="w-3.5 h-3.5" />
                {currentPrompt.key_type}
              </span>
            </div>

            <div>
              <div className="flex items-center justify-between mb-1.5">
                <span className="text-fg-subtle font-sans font-medium text-[11px]">
                  {t('hostKey.fingerprint')}
                </span>
                <button
                  type="button"
                  onClick={handleCopyFingerprint}
                  className="inline-flex items-center gap-1 text-[11px] font-sans text-sky-600 dark:text-sky-400 hover:text-sky-700 dark:hover:text-sky-300 transition-colors"
                >
                  {copied ? (
                    <>
                      <Check className="w-3 h-3 text-emerald-600 dark:text-emerald-400" />
                      <span className="text-emerald-600 dark:text-emerald-400 font-medium">{t('hostKey.copied')}</span>
                    </>
                  ) : (
                    <>
                      <Copy className="w-3 h-3" />
                      <span>{t('hostKey.copy')}</span>
                    </>
                  )}
                </button>
              </div>

              <div className="p-2.5 bg-surface-elevated dark:bg-black/50 border border-border-subtle rounded-lg text-emerald-700 dark:text-emerald-400 select-all break-all leading-relaxed text-[11px]">
                {currentPrompt.fingerprint}
              </div>
            </div>
          </div>

          {!isNew && (
            <div className="flex items-start gap-2.5 p-3.5 bg-rose-500/10 dark:bg-rose-950/20 border border-rose-500/20 rounded-xl text-xs text-rose-700 dark:text-rose-300">
              <AlertTriangle className="w-4 h-4 text-rose-600 dark:text-rose-400 flex-shrink-0 mt-0.5" />
              <p className="leading-relaxed">
                <Trans
                  t={t}
                  i18nKey="hostKey.changedWarning"
                  components={{ strong: <strong className="text-rose-800 dark:text-rose-200 font-semibold" /> }}
                />
              </p>
            </div>
          )}
        </div>

        {/* Footer Actions */}
        <div className="px-6 py-4 bg-surface-muted/40 border-t border-border-subtle flex flex-col sm:flex-row items-center justify-end gap-2.5">
          <button
            type="button"
            disabled={isSubmitting}
            onClick={() => handleDecision('reject')}
            className={`w-full sm:w-auto px-4 py-2 text-xs font-medium rounded-lg transition-colors ${
              !isNew
                ? 'bg-rose-600 hover:bg-rose-500 text-white shadow-lg shadow-rose-600/20'
                : 'text-fg-muted hover:text-fg hover:bg-fill-subtle border border-border-subtle'
            }`}
          >
            {!isNew ? t('hostKey.cancelRecommended') : t('hostKey.rejectAndCancel')}
          </button>

          {isNew && (
            <button
              type="button"
              disabled={isSubmitting}
              onClick={() => handleDecision('accept_once')}
              className="w-full sm:w-auto px-4 py-2 text-xs font-medium rounded-lg text-fg-secondary hover:text-fg bg-fill-subtle hover:bg-fill-hover border border-border-light transition-colors"
            >
              {t('hostKey.acceptOnce')}
            </button>
          )}

          <button
            type="button"
            disabled={isSubmitting}
            onClick={() => handleDecision('accept_and_remember')}
            className={`w-full sm:w-auto px-4 py-2 text-xs font-medium rounded-lg transition-colors flex items-center justify-center gap-1.5 ${
              isNew
                ? 'bg-sky-600 hover:bg-sky-500 dark:bg-sky-500 dark:hover:bg-sky-400 text-white shadow-lg shadow-sky-500/20 font-semibold'
                : 'bg-amber-600 hover:bg-amber-500 text-white border border-amber-500/30'
            }`}
          >
            {isNew ? t('hostKey.acceptAndRemember') : t('hostKey.replaceAndContinue')}
          </button>
        </div>
      </div>
    </div>
  );
};
