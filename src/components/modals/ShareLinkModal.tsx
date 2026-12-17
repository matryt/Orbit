import React, { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { AlertTriangle, Check, Copy, Link2, Loader2, X } from 'lucide-react';
import { FileEntry } from '../../types';
import { storageApi } from '../../services/storageApi';
import { useOrbitStore } from '../../store/useOrbitStore';
import {
  DURATION_PRESETS,
  DurationLabel,
  DurationUnit,
  formatDuration,
  parseDuration,
} from '../../lib/presignDuration';
import { isInsecureRemoteEndpoint } from '../../lib/s3Utils';
import { errorMessage } from '../../i18n/errors';

interface ShareLinkModalProps {
  file: FileEntry | null;
  profileId: string | undefined;
  /** S3 endpoint of the profile, used to warn about plain-HTTP links. */
  endpoint?: string;
  onClose: () => void;
}

interface GeneratedLink {
  url: string;
  expiresAt: Date;
  seconds: number;
}

export const ShareLinkModal: React.FC<ShareLinkModalProps> = ({ file, profileId, endpoint, onClose }) => {
  const locale = useOrbitStore((s) => s.resolvedLanguage);
  const { t } = useTranslation('modals');
  const [amount, setAmount] = useState('1');
  const [unit, setUnit] = useState<DurationUnit>('hours');
  const [link, setLink] = useState<GeneratedLink | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [isGenerating, setIsGenerating] = useState(false);
  const [copied, setCopied] = useState(false);
  const amountRef = useRef<HTMLInputElement>(null);

  // Reset the form whenever a new file is shared.
  useEffect(() => {
    if (!file) return;
    setAmount('1');
    setUnit('hours');
    setLink(null);
    setError(null);
    setCopied(false);
    const timer = setTimeout(() => amountRef.current?.select(), 50);
    return () => clearTimeout(timer);
  }, [file]);

  useEffect(() => {
    if (!file) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !isGenerating) {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [file, isGenerating, onClose]);

  if (!file) return null;

  const parsed = parseDuration(amount, unit);
  const validationError = 'error' in parsed ? t(parsed.error.key) : null;
  const durationLabel = (label: DurationLabel) => t(label.key, label.params);

  const insecureEndpoint = isInsecureRemoteEndpoint(endpoint);

  const applyPreset = (seconds: number) => {
    // Express the preset in the largest unit that divides it exactly.
    const units: DurationUnit[] = ['days', 'hours', 'minutes'];
    const factors: Record<DurationUnit, number> = { days: 86400, hours: 3600, minutes: 60 };
    const best = units.find((u) => seconds % factors[u] === 0) ?? 'minutes';
    setUnit(best);
    setAmount(String(seconds / factors[best]));
    setLink(null);
  };

  const handleGenerate = async (e: React.FormEvent) => {
    e.preventDefault();
    if ('error' in parsed) return;
    setIsGenerating(true);
    setError(null);
    setCopied(false);
    try {
      const url = await storageApi.presignedUrl(profileId, file.path, parsed.seconds);
      setLink({ url, seconds: parsed.seconds, expiresAt: new Date(Date.now() + parsed.seconds * 1000) });
    } catch (err: any) {
      const msg = errorMessage(err);
      setError(msg);
    } finally {
      setIsGenerating(false);
    }
  };

  const handleCopy = async () => {
    if (!link) return;
    try {
      await navigator.clipboard.writeText(link.url);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      setError(t('shareLink.copyFailed'));
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/60 backdrop-blur-sm animate-in fade-in duration-150"
      onClick={() => !isGenerating && onClose()}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="share-link-modal-title"
        onClick={(e) => e.stopPropagation()}
        className="w-full max-w-md bg-surface-elevated border border-border-light rounded-xl shadow-2xl overflow-hidden flex flex-col text-fg-secondary"
      >
        <div className="h-14 px-5 border-b border-border-subtle flex items-center justify-between bg-surface-muted/60 select-none flex-shrink-0">
          <div className="flex items-center gap-3 min-w-0">
            <div className="w-8 h-8 rounded-lg bg-emerald-500/10 border border-emerald-500/20 flex items-center justify-center text-emerald-600 dark:text-emerald-400 flex-shrink-0">
              <Link2 className="w-4 h-4" />
            </div>
            <div className="min-w-0">
              <h3 id="share-link-modal-title" className="text-sm font-semibold text-fg truncate">
                {t('shareLink.title')}
              </h3>
              <p className="text-[11px] text-fg-muted truncate max-w-[280px]" title={file.path}>
                {file.name}
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            disabled={isGenerating}
            aria-label={t('actions.closeDialog')}
            className="p-1.5 rounded-md hover:bg-fill-hover text-fg-muted hover:text-fg transition-colors disabled:opacity-50"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <form onSubmit={handleGenerate} className="p-5 space-y-4">
          {error && (
            <div className="p-2.5 rounded-lg bg-red-500/10 border border-red-500/20 text-red-600 dark:text-red-400 text-xs flex items-center gap-2">
              <AlertTriangle className="w-4 h-4 flex-shrink-0" />
              <span>{error}</span>
            </div>
          )}

          {insecureEndpoint && (
            <div className="p-2.5 rounded-lg bg-amber-500/10 border border-amber-500/20 text-amber-700 dark:text-amber-300 text-xs flex items-start gap-2">
              <AlertTriangle className="w-4 h-4 flex-shrink-0 mt-0.5" />
              <span>{t('shareLink.insecureEndpoint')}</span>
            </div>
          )}

          <div className="space-y-2">
            <label htmlFor="share-link-amount" className="block text-xs font-medium text-fg-secondary">
              {t('shareLink.validityLabel')}
            </label>
            <div className="flex gap-2">
              <input
                id="share-link-amount"
                ref={amountRef}
                type="number"
                min={1}
                step={1}
                value={amount}
                disabled={isGenerating}
                onChange={(e) => {
                  setAmount(e.target.value);
                  setLink(null);
                }}
                className="flex-1 px-3 py-1.5 rounded-lg bg-surface-muted border border-border-light text-xs text-fg font-mono focus:outline-none focus:border-indigo-500 focus:ring-1 focus:ring-indigo-500 transition-colors disabled:opacity-50"
              />
              <select
                aria-label={t('shareLink.unitLabel')}
                value={unit}
                disabled={isGenerating}
                onChange={(e) => {
                  setUnit(e.target.value as DurationUnit);
                  setLink(null);
                }}
                className="px-3 py-1.5 rounded-lg bg-surface-muted border border-border-light text-xs text-fg focus:outline-none focus:border-indigo-500 focus:ring-1 focus:ring-indigo-500 transition-colors disabled:opacity-50"
              >
                <option value="minutes">{t('shareLink.units.minutes')}</option>
                <option value="hours">{t('shareLink.units.hours')}</option>
                <option value="days">{t('shareLink.units.days')}</option>
              </select>
            </div>
            <div className="flex flex-wrap gap-1.5">
              {DURATION_PRESETS.map((preset) => {
                const active = 'seconds' in parsed && parsed.seconds === preset.seconds;
                return (
                  <button
                    key={preset.seconds}
                    type="button"
                    disabled={isGenerating}
                    onClick={() => applyPreset(preset.seconds)}
                    className={`px-2 py-0.5 rounded-md text-[11px] border transition-colors disabled:opacity-50 ${
                      active
                        ? 'bg-indigo-600/20 dark:bg-indigo-600/30 border-indigo-500/50 text-indigo-700 dark:text-white font-medium'
                        : 'bg-fill-subtle border-border-subtle text-fg-muted hover:text-fg hover:bg-fill-hover'
                    }`}
                  >
                    {durationLabel(preset.label)}
                  </button>
                );
              })}
            </div>
            {validationError ? (
              <p className="text-[11px] text-red-600 dark:text-red-400">{validationError}</p>
            ) : (
              <p className="text-[11px] text-fg-subtle">
                {t('shareLink.maxHint')}
              </p>
            )}
          </div>

          {link && (
            <div className="space-y-2">
              <div className="flex gap-2">
                <input
                  type="text"
                  readOnly
                  value={link.url}
                  aria-label={t('shareLink.linkLabel')}
                  onFocus={(e) => e.target.select()}
                  className="flex-1 min-w-0 px-3 py-1.5 rounded-lg bg-surface-inset border border-border-light text-[11px] text-fg-secondary font-mono focus:outline-none focus:border-indigo-500"
                />
                <button
                  type="button"
                  onClick={handleCopy}
                  className="px-3 py-1.5 rounded-md bg-fill-hover hover:bg-fill-strong text-xs text-fg transition-colors flex items-center gap-1.5 flex-shrink-0"
                >
                  {copied ? <Check className="w-3.5 h-3.5 text-emerald-500 dark:text-emerald-400" /> : <Copy className="w-3.5 h-3.5" />}
                  <span>{copied ? t('shareLink.copied') : t('shareLink.copy')}</span>
                </button>
              </div>
              <p className="text-[11px] text-fg-subtle">
                {t('shareLink.validUntil', {
                  duration: formatDuration(link.seconds).map(durationLabel).join(' '),
                  date: link.expiresAt.toLocaleString(locale, { dateStyle: 'medium', timeStyle: 'short' }),
                })}
              </p>
            </div>
          )}

          <div className="flex items-center justify-end gap-2 pt-2 border-t border-border-subtle">
            <button
              type="button"
              onClick={onClose}
              disabled={isGenerating}
              className="px-3 py-1.5 rounded-md hover:bg-fill-hover text-xs text-fg-muted hover:text-fg transition-colors disabled:opacity-50"
            >
              {t('actions.close')}
            </button>
            <button
              type="submit"
              disabled={isGenerating || Boolean(validationError)}
              className="px-4 py-1.5 rounded-md bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-medium transition-colors flex items-center gap-1.5 disabled:opacity-50"
            >
              {isGenerating && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
              <span>{link ? t('shareLink.regenerate') : t('shareLink.generate')}</span>
            </button>
          </div>
        </form>
      </div>
    </div>
  );
};
