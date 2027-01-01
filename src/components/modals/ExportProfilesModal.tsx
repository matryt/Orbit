import React, { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { savedProfileDefinition, useOrbitFields } from '../../store/useOrbitStore';
import { X, Copy, Check, Download, Shield } from 'lucide-react';
import { sanitizeProfileForExport } from '../../lib/profileExport';

export const ExportProfilesModal: React.FC = () => {
  const { isExportModalOpen, setExportModalOpen, profiles } = useOrbitFields(
    'isExportModalOpen',
    'setExportModalOpen',
    'profiles',
  );
  const { t } = useTranslation('modals');
  const [copied, setCopied] = useState(false);

  if (!isExportModalOpen) return null;

  // Orphan entries carry no usable configuration and are left out.
  const sanitizedProfiles = profiles.filter((p) => !p.orphan).map((p) => sanitizeProfileForExport(savedProfileDefinition(p)));

  const jsonString = JSON.stringify(sanitizedProfiles, null, 2);

  const handleCopy = () => {
    navigator.clipboard.writeText(jsonString);
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };

  const handleDownload = () => {
    const blob = new Blob([jsonString], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'orbit-connections.json';
    a.click();
    URL.revokeObjectURL(url);
  };

  return (
    <div className="fixed inset-0 z-50 bg-black/60 backdrop-blur-sm flex items-center justify-center p-4 animate-in fade-in duration-150">
      <div className="w-full max-w-lg bg-surface-elevated border border-border-light rounded-xl shadow-2xl overflow-hidden flex flex-col max-h-[90vh]">
        {/* Header */}
        <div className="h-12 px-5 border-b border-border-subtle flex items-center justify-between bg-surface-muted/60 select-none flex-shrink-0">
          <div className="flex items-center gap-2">
            <h2 className="text-sm font-semibold text-fg">{t('export.title')}</h2>
            <span className="flex items-center gap-1 text-[10px] text-emerald-700 dark:text-emerald-400 bg-emerald-500/10 border border-emerald-500/25 dark:border-emerald-500/20 px-2 py-0.5 rounded-full font-medium">
              <Shield className="w-3 h-3" /> {t('export.noSecrets')}
            </span>
          </div>
          <button
            onClick={() => setExportModalOpen(false)}
            className="p-1.5 rounded-md hover:bg-fill-hover text-fg-muted hover:text-fg transition-colors"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Content */}
        <div className="p-4 space-y-3 overflow-y-auto flex-1">
          <p className="text-xs text-fg-muted">
            {t('export.description')}
          </p>
          <div className="relative">
            <pre className="max-h-64 overflow-auto p-3 rounded-lg bg-surface-inset border border-border-subtle text-[11px] font-mono text-fg-secondary leading-relaxed select-text">
              <code>{jsonString}</code>
            </pre>
          </div>
        </div>

        {/* Footer Actions */}
        <div className="p-4 border-t border-border-subtle bg-surface-muted/40 flex items-center justify-end gap-2 flex-shrink-0">
          <button
            onClick={handleCopy}
            className="px-3 py-1.5 rounded-md text-xs font-medium bg-fill-subtle hover:bg-fill-hover text-fg-secondary border border-border-subtle transition-all flex items-center gap-1.5"
          >
            {copied ? <Check className="w-3.5 h-3.5 text-emerald-500 dark:text-emerald-400" /> : <Copy className="w-3.5 h-3.5" />}
            <span>{copied ? t('export.copied') : t('export.copy')}</span>
          </button>
          <button
            onClick={handleDownload}
            className="px-4 py-1.5 rounded-md text-xs font-medium bg-indigo-600 hover:bg-indigo-500 text-white shadow-md transition-all flex items-center gap-1.5"
          >
            <Download className="w-3.5 h-3.5" />
            <span>{t('export.download')}</span>
          </button>
        </div>
      </div>
    </div>
  );
};

