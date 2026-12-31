import React, { useState, useEffect, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { useOrbitFields } from '../../store/useOrbitStore';
import { storageApi } from '../../services/storageApi';
import {
  X,
  Check,
  Upload,
  FileText,
  AlertTriangle,
  FolderOpen,
  Route,
  Terminal,
} from 'lucide-react';
import { open as openFileDialog } from '@tauri-apps/plugin-dialog';
import type { ConnectionProfile } from '../../types';
import { parseAndValidateProfilesJson, type ImportMessage } from '../../lib/profileImport';
import { errorMessage } from '../../i18n/errors';
import type { BackendMessage } from '../../lib/backendError';
import { logger } from '../../lib/logger';

type ImportTab = 'ssh' | 'json';

export const ImportProfilesModal: React.FC = () => {
  const { isImportModalOpen, setImportModalOpen, importProfiles, profiles: existingProfiles } = useOrbitFields(
    'isImportModalOpen',
    'setImportModalOpen',
    'importProfiles',
    'profiles',
  );
  const { t } = useTranslation('modals');

  const [activeTab, setActiveTab] = useState<ImportTab>('ssh');
  const [sshConfigPath, setSshConfigPath] = useState<string>('~/.ssh/config');
  const [isLoadingSsh, setIsLoadingSsh] = useState<boolean>(false);
  const [sshError, setSshError] = useState<string | null>(null);
  const [detectedSshProfiles, setDetectedSshProfiles] = useState<ConnectionProfile[]>([]);
  const [sshWarnings, setSshWarnings] = useState<BackendMessage[]>([]);
  const [selectedProfileIds, setSelectedProfileIds] = useState<Set<string>>(new Set());

  // JSON Tab states
  const [jsonInput, setJsonInput] = useState<string>('');
  const [jsonError, setJsonError] = useState<string | null>(null);
  const [jsonWarnings, setJsonWarnings] = useState<ImportMessage[]>([]);
  const [parsedJsonProfiles, setParsedJsonProfiles] = useState<ConnectionProfile[]>([]);

  const [isImporting, setIsImporting] = useState<boolean>(false);
  const [importSuccessMessage, setImportSuccessMessage] = useState<string | null>(null);

  const closeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const sshLoadSeqRef = useRef<number>(0);

  // Automatically load ~/.ssh/config when the modal opens on the SSH tab
  useEffect(() => {
    if (isImportModalOpen && activeTab === 'ssh' && detectedSshProfiles.length === 0 && !sshError) {
      loadSshConfig('~/.ssh/config');
    }
  }, [isImportModalOpen, activeTab]);

  useEffect(() => {
    return () => {
      if (closeTimerRef.current) {
        clearTimeout(closeTimerRef.current);
      }
    };
  }, []);

  const handleClose = () => {
    if (closeTimerRef.current) {
      clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
    setImportSuccessMessage(null);
    setImportModalOpen(false);
  };

  if (!isImportModalOpen) return null;

  // A warning embedding a validation error renders it through its `{{cause}}` placeholder.
  const translateMessage = (message: ImportMessage): string =>
    t(message.key, {
      ...message.params,
      ...(message.cause ? { cause: translateMessage(message.cause) } : {}),
    });

  const loadSshConfig = async (path: string) => {
    const currentSeq = ++sshLoadSeqRef.current;
    setIsLoadingSsh(true);
    setSshError(null);
    setSshWarnings([]);
    try {
      const res = await storageApi.readSshConfig(path === '~/.ssh/config' ? undefined : path);
      if (sshLoadSeqRef.current !== currentSeq) return;
      setDetectedSshProfiles(res.profiles);
      setSshWarnings(res.warnings);
      // Select all detected profiles by default
      setSelectedProfileIds(new Set(res.profiles.map((p) => p.id)));
      if (res.profiles.length === 0 && res.warnings.length === 0) {
        setSshError(t('import.ssh.noProfiles'));
      }
    } catch (err: any) {
      if (sshLoadSeqRef.current !== currentSeq) return;
      setDetectedSshProfiles([]);
      setSelectedProfileIds(new Set());
      setSshError(errorMessage(err, t('import.ssh.readFailed')));
    } finally {
      if (sshLoadSeqRef.current === currentSeq) {
        setIsLoadingSsh(false);
      }
    }
  };

  const handleBrowseSshFile = async () => {
    try {
      const selected = await openFileDialog({
        multiple: false,
        directory: false,
        title: t('import.ssh.dialogTitle'),
      });
      if (selected && typeof selected === 'string') {
        setSshConfigPath(selected);
        loadSshConfig(selected);
      }
    } catch (err) {
      logger.error('SSH config file selection failed:', err);
    }
  };

  const handleBrowseJsonFile = async () => {
    try {
      const selected = await openFileDialog({
        multiple: false,
        directory: false,
        title: t('import.json.dialogTitle'),
        filters: [{ name: 'JSON', extensions: ['json'] }],
      });
      if (selected && typeof selected === 'string') {
        try {
          const content = await (window as any).__TAURI__?.fs?.readTextFile(selected);
          if (content !== undefined && content !== null) {
            handleJsonChange(content);
          } else {
            handleJsonChange('');
            setJsonError(t('import.json.emptyFile'));
          }
        } catch (readErr: any) {
          setJsonInput('');
          setParsedJsonProfiles([]);
          setJsonError(t('import.json.readFailed', { error: errorMessage(readErr, t('import.json.unreadableFile')) }));
        }
      }
    } catch (err) {
      logger.error('JSON file selection failed:', err);
    }
  };

  const handleJsonChange = (content: string) => {
    setJsonInput(content);
    setJsonError(null);
    setJsonWarnings([]);
    if (!content.trim()) {
      setParsedJsonProfiles([]);
      return;
    }
    const { profiles, warnings } = parseAndValidateProfilesJson(
      content,
      existingProfiles,
      t('import.defaultProfileName')
    );
    setParsedJsonProfiles(profiles);
    setJsonWarnings(warnings);
    if (profiles.length === 0 && warnings.length > 0) {
      setJsonError(translateMessage(warnings[0]));
    }
  };

  const toggleSelectProfile = (id: string) => {
    setSelectedProfileIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const toggleSelectAllSsh = () => {
    if (selectedProfileIds.size === detectedSshProfiles.length) {
      setSelectedProfileIds(new Set());
    } else {
      setSelectedProfileIds(new Set(detectedSshProfiles.map((p) => p.id)));
    }
  };

  const handleExecuteImport = async () => {
    setIsImporting(true);
    setImportSuccessMessage(null);
    try {
      const rawProfilesToImport =
        activeTab === 'ssh'
          ? detectedSshProfiles.filter((p) => selectedProfileIds.has(p.id))
          : parsedJsonProfiles;

      if (rawProfilesToImport.length === 0) return;

      const existingIds = new Set(existingProfiles.map((p) => p.id));
      const commitIdMapping = new Map<string, string>();

      // Ensure that if a collision occurs with profiles persisted since preview, fresh IDs are allocated
      const sanitizedBatch = rawProfilesToImport.map((p) => {
        let finalId = p.id;
        if (existingIds.has(finalId)) {
          finalId = `prof-${Date.now()}-${Math.floor(Math.random() * 900000) + 100000}`;
          commitIdMapping.set(p.id, finalId);
        }
        return { ...p, id: finalId };
      });

      const importedIds = new Set(sanitizedBatch.map((p) => p.id));

      const profilesToImport = sanitizedBatch.map((p) => {
        let bastionPid = p.bastion?.profileId;
        if (bastionPid && commitIdMapping.has(bastionPid)) {
          bastionPid = commitIdMapping.get(bastionPid);
        }

        if (bastionPid && !importedIds.has(bastionPid) && !existingIds.has(bastionPid)) {
          // If inline host exists, preserve inline configuration but drop the broken profileId
          if (p.bastion?.host && p.bastion.host.trim()) {
            return {
              ...p,
              bastion: {
                ...p.bastion,
                profileId: undefined,
              },
            };
          } else {
            // No inline host available: disable the bastion to prevent invalid state
            return {
              ...p,
              bastion: {
                ...p.bastion,
                enabled: false,
                profileId: undefined,
              },
            };
          }
        }
        return bastionPid !== p.bastion?.profileId
          ? { ...p, bastion: p.bastion ? { ...p.bastion, profileId: bastionPid } : undefined }
          : p;
      });

      const count = await importProfiles(profilesToImport);
      setImportSuccessMessage(t('import.success', { count }));
      if (closeTimerRef.current) clearTimeout(closeTimerRef.current);
      closeTimerRef.current = setTimeout(() => {
        handleClose();
      }, 1200);
    } catch (err: any) {
      alert(t('import.failed', { error: errorMessage(err, t('import.unknownError')) }));
    } finally {
      setIsImporting(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 bg-black/60 backdrop-blur-sm flex items-center justify-center p-4 animate-in fade-in duration-150">
      <div className="w-full max-w-2xl bg-surface-elevated border border-border-light rounded-xl shadow-2xl overflow-hidden flex flex-col max-h-[90vh]">
        {/* Header */}
        <div className="h-12 px-5 border-b border-border-subtle flex items-center justify-between bg-surface-muted/60 select-none flex-shrink-0">
          <div className="flex items-center gap-2">
            <Upload className="w-4 h-4 text-indigo-500 dark:text-indigo-400" />
            <h2 className="text-sm font-semibold text-fg">{t('import.title')}</h2>
          </div>
          <button
            onClick={handleClose}
            className="p-1.5 rounded-md hover:bg-fill-hover text-fg-muted hover:text-fg transition-colors"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Tab Selection */}
        <div className="flex items-center gap-1 px-5 pt-3 border-b border-border-subtle bg-surface-muted/30">
          <button
            type="button"
            onClick={() => setActiveTab('ssh')}
            className={`flex items-center gap-2 px-3 py-2 text-xs font-medium border-b-2 transition-colors ${activeTab === 'ssh'
                ? 'border-indigo-500 text-fg'
                : 'border-transparent text-fg-muted hover:text-fg-secondary'
              }`}
          >
            <Terminal className="w-3.5 h-3.5" />
            <span>OpenSSH (.ssh/config)</span>
          </button>
          <button
            type="button"
            onClick={() => setActiveTab('json')}
            className={`flex items-center gap-2 px-3 py-2 text-xs font-medium border-b-2 transition-colors ${activeTab === 'json'
                ? 'border-indigo-500 text-fg'
                : 'border-transparent text-fg-muted hover:text-fg-secondary'
              }`}
          >
            <FileText className="w-3.5 h-3.5" />
            <span>{t('import.tabs.json')}</span>
          </button>
        </div>

        {/* Modal Body */}
        <div className="p-5 overflow-y-auto flex-1 space-y-4">
          {activeTab === 'ssh' && (
            <div className="space-y-4">
              <div className="space-y-1.5">
                <label className="text-xs font-medium text-fg-secondary">{t('import.ssh.pathLabel')}</label>
                <div className="flex items-center gap-2">
                  <input
                    type="text"
                    value={sshConfigPath}
                    onChange={(e) => setSshConfigPath(e.target.value)}
                    placeholder="~/.ssh/config"
                    className="flex-1 bg-surface-muted border border-border-light rounded-md px-3 py-1.5 text-xs text-fg placeholder-fg-subtle focus:outline-none focus:border-indigo-500"
                  />
                  <button
                    type="button"
                    onClick={handleBrowseSshFile}
                    className="px-3 py-1.5 rounded-md text-xs font-medium bg-fill-subtle hover:bg-fill-hover text-fg-secondary border border-border-subtle flex items-center gap-1.5"
                    title={t('import.ssh.browseTitle')}
                  >
                    <FolderOpen className="w-3.5 h-3.5 text-fg-muted" />
                    <span>{t('actions.browse')}</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => loadSshConfig(sshConfigPath)}
                    disabled={isLoadingSsh}
                    className="px-3 py-1.5 rounded-md text-xs font-medium bg-indigo-600 hover:bg-indigo-500 text-white transition-all disabled:opacity-50"
                  >
                    {isLoadingSsh ? t('import.ssh.loading') : t('import.ssh.load')}
                  </button>
                </div>
              </div>

              {sshError && (
                <div className="p-3 rounded-lg bg-red-500/10 border border-red-500/20 text-xs text-red-700 dark:text-red-300 flex items-start gap-2">
                  <AlertTriangle className="w-4 h-4 text-red-500 dark:text-red-400 flex-shrink-0 mt-0.5" />
                  <p>{sshError}</p>
                </div>
              )}

              {sshWarnings.length > 0 && (
                <div className="p-3 rounded-lg bg-amber-500/10 border border-amber-500/20 text-xs text-amber-800 dark:text-amber-300 space-y-1">
                  <div className="flex items-center gap-1.5 font-medium">
                    <AlertTriangle className="w-3.5 h-3.5 text-amber-600 dark:text-amber-400 flex-shrink-0" />
                    <span>{t('import.ssh.warningsTitle')}</span>
                  </div>
                  <ul className="list-disc list-inside space-y-0.5 text-[11px] text-amber-700 dark:text-amber-200/80">
                    {sshWarnings.map((w, idx) => (
                      <li key={idx}>{errorMessage(w)}</li>
                    ))}
                  </ul>
                </div>
              )}

              {detectedSshProfiles.length > 0 && (
                <div className="space-y-2">
                  <div className="flex items-center justify-between text-xs text-fg-muted px-1">
                    <span className="font-medium text-fg-secondary">
                      {t('import.ssh.summary', {
                        detected: t('import.ssh.detected', { count: detectedSshProfiles.length }),
                        selected: t('import.ssh.selected', { count: selectedProfileIds.size }),
                      })}
                    </span>
                    <button
                      type="button"
                      onClick={toggleSelectAllSsh}
                      className="text-indigo-600 dark:text-indigo-400 hover:text-indigo-500 dark:hover:text-indigo-300 transition-colors"
                    >
                      {selectedProfileIds.size === detectedSshProfiles.length
                        ? t('import.ssh.deselectAll')
                        : t('import.ssh.selectAll')}
                    </button>
                  </div>

                  <div className="space-y-1.5 max-h-72 overflow-y-auto pr-1">
                    {detectedSshProfiles.map((p) => {
                      const isSelected = selectedProfileIds.has(p.id);
                      return (
                        <div
                          key={p.id}
                          onClick={() => toggleSelectProfile(p.id)}
                          className={`p-2.5 rounded-lg border transition-all cursor-pointer flex items-center justify-between gap-3 ${isSelected
                              ? 'bg-indigo-500/10 border-indigo-500/35 dark:border-indigo-500/30 text-fg'
                              : 'bg-fill-subtle border-border-subtle text-fg-muted hover:bg-fill-hover'
                            }`}
                        >
                          <div className="flex items-center gap-3 min-w-0">
                            <input
                              type="checkbox"
                              checked={isSelected}
                              onChange={() => toggleSelectProfile(p.id)}
                              onClick={(e) => e.stopPropagation()}
                              className="rounded border-zinc-300 dark:border-zinc-700 bg-surface-elevated dark:bg-surface text-indigo-500 focus:ring-0 cursor-pointer"
                            />
                            <div className="min-w-0">
                              <div className="flex items-center gap-2">
                                <span className="text-xs font-semibold text-fg truncate">{p.name}</span>
                                {p.authType === 'agent' && (
                                  <span className="text-[10px] bg-emerald-500/10 text-emerald-700 dark:text-emerald-400 border border-emerald-500/25 dark:border-emerald-500/20 px-1.5 py-0.2 rounded font-mono">
                                    {t('import.ssh.agentBadge')}
                                  </span>
                                )}
                                {p.bastion?.enabled && (
                                  <span className="flex items-center gap-1 text-[10px] bg-sky-500/10 text-sky-700 dark:text-sky-400 border border-sky-500/25 dark:border-sky-500/20 px-1.5 py-0.2 rounded font-mono">
                                    <Route className="w-2.5 h-2.5" /> {t('import.ssh.bastionBadge')}
                                  </span>
                                )}
                              </div>
                              <div className="text-[11px] text-fg-muted flex items-center gap-2 mt-0.5 truncate">
                                <span>
                                  {p.username ? `${p.username}@` : ''}
                                  {p.host}:{p.port || 22}
                                </span>
                                {p.keyPath && (
                                  <span className="text-fg-subtle truncate" title={p.keyPath}>
                                    {t('import.ssh.key', { name: p.keyPath.split('/').pop() })}
                                  </span>
                                )}
                                {p.bastion?.enabled && (
                                  <span className="text-sky-600 dark:text-sky-400/80 truncate">
                                    {t('import.ssh.via', { target: p.bastion.profileId ? p.bastion.profileId : p.bastion.host })}
                                  </span>
                                )}
                              </div>
                            </div>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}
            </div>
          )}

          {activeTab === 'json' && (
            <div className="space-y-4">
              <div className="space-y-1.5">
                <div className="flex items-center justify-between">
                  <label className="text-xs font-medium text-fg-secondary">{t('import.json.contentLabel')}</label>
                  <button
                    type="button"
                    onClick={handleBrowseJsonFile}
                    className="text-xs text-indigo-600 dark:text-indigo-400 hover:text-indigo-500 dark:hover:text-indigo-300 flex items-center gap-1"
                  >
                    <FolderOpen className="w-3 h-3" />
                    <span>{t('import.json.openFile')}</span>
                  </button>
                </div>
                <textarea
                  value={jsonInput}
                  onChange={(e) => handleJsonChange(e.target.value)}
                  placeholder={t('import.json.placeholder')}
                  rows={8}
                  className="w-full bg-surface-muted border border-border-light rounded-md p-3 text-xs font-mono text-fg-secondary placeholder-fg-subtle focus:outline-none focus:border-indigo-500 leading-relaxed"
                />
              </div>

              {jsonError && (
                <div className="p-3 rounded-lg bg-red-500/10 border border-red-500/20 text-xs text-red-700 dark:text-red-300 flex items-start gap-2">
                  <AlertTriangle className="w-4 h-4 text-red-500 dark:text-red-400 flex-shrink-0 mt-0.5" />
                  <p>{jsonError}</p>
                </div>
              )}

              {jsonWarnings.length > 0 && (
                <div className="p-3 rounded-lg bg-amber-500/10 border border-amber-500/20 text-xs text-amber-800 dark:text-amber-300 space-y-1">
                  <div className="flex items-center gap-1.5 font-medium">
                    <AlertTriangle className="w-3.5 h-3.5 text-amber-600 dark:text-amber-400 flex-shrink-0" />
                    <span>{t('import.json.warningsTitle')}</span>
                  </div>
                  <ul className="list-disc list-inside space-y-0.5 text-[11px] text-amber-700 dark:text-amber-200/80">
                    {jsonWarnings.map((w, idx) => (
                      <li key={idx}>{translateMessage(w)}</li>
                    ))}
                  </ul>
                </div>
              )}

              {parsedJsonProfiles.length > 0 && (
                <div className="p-3 rounded-lg bg-emerald-500/10 border border-emerald-500/20 text-xs text-emerald-700 dark:text-emerald-300 flex items-center justify-between">
                  <span className="flex items-center gap-1.5 font-medium">
                    <Check className="w-4 h-4 text-emerald-600 dark:text-emerald-400" />
                    {t('import.json.ready', { count: parsedJsonProfiles.length })}
                  </span>
                </div>
              )}
            </div>
          )}
        </div>

        {/* Footer Actions */}
        <div className="p-4 border-t border-border-subtle bg-surface-muted/40 flex items-center justify-between flex-shrink-0">
          <div className="text-xs text-fg-muted">
            {importSuccessMessage ? (
              <span className="text-emerald-600 dark:text-emerald-400 font-medium flex items-center gap-1.5">
                <Check className="w-3.5 h-3.5" /> {importSuccessMessage}
              </span>
            ) : (
              <span className="text-fg-subtle text-[11px]">
                {activeTab === 'ssh'
                  ? t('import.ssh.footerHint')
                  : t('import.json.footerHint')}
              </span>
            )}
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={handleClose}
              className="px-3 py-1.5 rounded-md text-xs font-medium text-fg-secondary hover:text-fg hover:bg-fill-subtle transition-colors"
            >
              {t('actions.close')}
            </button>
            <button
              type="button"
              onClick={handleExecuteImport}
              disabled={
                isImporting ||
                (activeTab === 'ssh' && selectedProfileIds.size === 0) ||
                (activeTab === 'json' && parsedJsonProfiles.length === 0)
              }
              className="px-4 py-1.5 rounded-md text-xs font-medium bg-indigo-600 hover:bg-indigo-500 text-white shadow-md transition-all flex items-center gap-1.5 disabled:opacity-50 disabled:cursor-not-allowed"
            >
              <Upload className="w-3.5 h-3.5" />
              <span>
                {isImporting
                  ? t('import.importing')
                  : activeTab === 'ssh'
                    ? t('import.submit', { selected: selectedProfileIds.size })
                    : t('import.submit', { selected: parsedJsonProfiles.length })}
              </span>
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
