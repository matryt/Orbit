import React, { useState, useEffect, useRef } from 'react';
import { createPortal } from 'react-dom';
import { useOrbitStore } from '../../store/useOrbitStore';
import { APP_VERSION } from '../../version';
import { ConnectionProfile } from '../../types';
import {
  Plus,
  Download,
  Upload,
  Server,
  Cloud,
  Boxes,
  ShieldCheck,
  Loader2,
  Trash2,
  MoreVertical,
  Power,
  Play,
  Pencil,
  Rocket,
  Sun,
  Moon,
  Monitor,
  AlertTriangle,
  GitBranch,
  RotateCcw,
  Copy,
  Folder,
  FolderInput,
  FolderMinus,
  FolderPlus,
  ChevronRight,
  Check,
  Languages,
  Globe,
} from 'lucide-react';
import type { ThemePreference } from '../../lib/theme';
import { LOCKED_LANGUAGE, type LanguagePreference } from '../../i18n/language';
import { useTranslation } from 'react-i18next';
import { isOrphanProfile, isSharedProfile, profileActions } from '../../lib/profileSharing';
import {
  MAX_FOLDER_NAME_LENGTH,
  ProfileFolder,
  folderKey,
  groupProfilesByFolder,
  listFolders,
  loadCollapsedFolders,
  normalizeFolderName,
  profilesInFolder,
  resolveFolderName,
  saveCollapsedFolders,
  validateFolderName,
} from '../../lib/profileFolders';
import { errorMessage } from '../../i18n/errors';
import { IS_MAC } from '../../lib/platform';

/** Folder name prompt: create a folder for some profiles, or rename an existing one. */
type FolderDialog =
  | { mode: 'create'; profileIds: string[] }
  | { mode: 'rename'; folder: string };

const THEME_OPTIONS: { value: ThemePreference; Icon: React.ComponentType<{ className?: string }> }[] = [
  { value: 'light', Icon: Sun },
  { value: 'dark', Icon: Moon },
  { value: 'system', Icon: Monitor },
];

const LANGUAGE_OPTIONS: LanguagePreference[] = ['system', 'fr', 'en'];

export const Sidebar: React.FC = () => {
  const { t } = useTranslation();
  const {
    profiles,
    activeProfileId,
    setActiveProfile,
    deleteProfile,
    resetProfileOverride,
    setSharedSourcesModalOpen,
    setNetworkSettingsModalOpen,
    disconnectProfile,
    confirmCloseLocalEdits,
    connectProfile,
    setEditingProfile,
    setDuplicatingProfile,
    setNewConnectionModalOpen,
    setExportModalOpen,
    setImportModalOpen,
    isConnecting,
    checkForUpdates,
    availableUpdate,
    theme,
    setTheme,
    language,
    resolvedLanguage,
    setLanguage,
    moveProfilesToFolder,
    openNewConnectionInFolder,
  } = useOrbitStore();

  const [menuOpenProfileId, setMenuOpenProfileId] = useState<string | null>(null);
  const [profileToDelete, setProfileToDelete] = useState<ConnectionProfile | null>(null);
  const menuContainerRef = useRef<HTMLDivElement>(null);
  const languageMenuRef = useRef<HTMLDivElement>(null);
  const optionsButtonsRef = useRef<Map<string, HTMLButtonElement>>(new Map());
  const triggerButtonRef = useRef<HTMLElement | null>(null);
  const newConnectionButtonRef = useRef<HTMLButtonElement>(null);
  const cancelButtonRef = useRef<HTMLButtonElement>(null);
  const confirmButtonRef = useRef<HTMLButtonElement>(null);

  // Folders
  const groupedProfiles = React.useMemo(() => groupProfilesByFolder(profiles), [profiles]);
  const existingFolders = React.useMemo(() => listFolders(profiles), [profiles]);
  const [collapsedFolders, setCollapsedFolders] = useState<Set<string>>(() => loadCollapsedFolders());
  const [menuOpenFolder, setMenuOpenFolder] = useState<string | null>(null);
  const [isLanguageMenuOpen, setLanguageMenuOpen] = useState(false);
  const [moveMenuProfileId, setMoveMenuProfileId] = useState<string | null>(null);
  const [folderDialog, setFolderDialog] = useState<FolderDialog | null>(null);
  const [folderDialogName, setFolderDialogName] = useState('');
  const [folderDialogError, setFolderDialogError] = useState<string | null>(null);
  const [folderDialogBusy, setFolderDialogBusy] = useState(false);
  const folderInputRef = useRef<HTMLInputElement>(null);
  const folderDialogTriggerRef = useRef<HTMLElement | null>(null);

  const toggleFolder = (name: string) => {
    setCollapsedFolders((prev) => {
      const next = new Set(prev);
      const key = folderKey(name);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      saveCollapsedFolders(next);
      return next;
    });
  };

  const closeMenus = () => {
    setMenuOpenProfileId(null);
    setMenuOpenFolder(null);
    setMoveMenuProfileId(null);
  };

  const moveProfiles = async (ids: string[], folder: string | undefined) => {
    closeMenus();
    try {
      await moveProfilesToFolder(ids, folder);
      // Reveal the destination so the moved connection does not seem to vanish.
      const target = normalizeFolderName(folder);
      if (target && collapsedFolders.has(folderKey(target))) toggleFolder(target);
    } catch (err) {
      // The store already reflects what was stored: retrying moves only what is left.
      console.error('Failed to move profiles:', err);
      useOrbitStore.setState({
        connectionError: t('profiles.moveFailed', { error: errorMessage(err) }),
      });
    }
  };

  const openFolderDialog = (dialog: FolderDialog) => {
    // Remember the control that opened the dialog to give focus back on close.
    folderDialogTriggerRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    closeMenus();
    setFolderDialogName(dialog.mode === 'rename' ? dialog.folder : '');
    setFolderDialogError(null);
    setFolderDialogBusy(false);
    setFolderDialog(dialog);
  };

  const submitFolderDialog = async () => {
    if (!folderDialog || folderDialogBusy) return;
    const name = normalizeFolderName(folderDialogName);
    if (!name) {
      setFolderDialogError(t('folders.nameRequired'));
      return;
    }
    const error = validateFolderName(name);
    if (error) {
      setFolderDialogError(t(error.key, error.params));
      return;
    }
    let ids: string[];
    let target: string;
    let updateCollapsed: (() => void) | null = null;
    if (folderDialog.mode === 'rename') {
      ids = profilesInFolder(profiles, folderDialog.folder).map((p) => p.id);
      // A case-only rename keeps the typed spelling; any other name may merge into an existing folder.
      target = folderKey(name) === folderKey(folderDialog.folder) ? name : resolveFolderName(name, existingFolders)!;
      // A plain rename keeps the collapsed state; a merge shows the resulting folder expanded.
      const oldKey = folderKey(folderDialog.folder);
      const newKey = folderKey(target);
      const keepCollapsed = collapsedFolders.has(oldKey) && (newKey === oldKey || !existingFolders.some((f) => folderKey(f) === newKey));
      // Applied only once the rename is saved, so a failure leaves the folder as it was.
      updateCollapsed = () =>
        setCollapsedFolders((prev) => {
          const next = new Set(prev);
          next.delete(oldKey);
          if (keepCollapsed) next.add(newKey);
          else next.delete(newKey);
          saveCollapsedFolders(next);
          return next;
        });
    } else {
      ids = folderDialog.profileIds;
      target = resolveFolderName(name, existingFolders)!;
    }
    setFolderDialogBusy(true);
    try {
      await moveProfilesToFolder(ids, target);
      updateCollapsed?.();
      setFolderDialog(null);
    } catch (err) {
      setFolderDialogError(t('folders.saveFailed', { error: errorMessage(err) }));
    } finally {
      setFolderDialogBusy(false);
    }
  };

  const folderDialogOpen = folderDialog !== null;
  useEffect(() => {
    if (folderDialogOpen) {
      requestAnimationFrame(() => folderInputRef.current?.select());
      return;
    }
    const trigger = folderDialogTriggerRef.current;
    if (!trigger) return;
    folderDialogTriggerRef.current = null;
    // The trigger may sit in a menu that closed meanwhile.
    if (document.contains(trigger)) trigger.focus();
    else newConnectionButtonRef.current?.focus();
  }, [folderDialogOpen]);

  // Keeps Tab / Shift+Tab inside the folder dialog while it is open.
  const trapFolderDialogFocus = (e: React.KeyboardEvent<HTMLElement>) => {
    if (e.key !== 'Tab') return;
    const focusable = Array.from(
      e.currentTarget.querySelectorAll<HTMLElement>('input, button:not([disabled])')
    );
    if (focusable.length === 0) return;
    const first = focusable[0];
    const last = focusable[focusable.length - 1];
    if (e.shiftKey && (document.activeElement === first || !e.currentTarget.contains(document.activeElement))) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && document.activeElement === last) {
      e.preventDefault();
      first.focus();
    }
  };

  // Manage focus when confirmation modal opens and closes
  useEffect(() => {
    if (profileToDelete) {
      requestAnimationFrame(() => {
        cancelButtonRef.current?.focus();
      });
    } else if (triggerButtonRef.current) {
      if (document.contains(triggerButtonRef.current)) {
        triggerButtonRef.current.focus();
      } else {
        newConnectionButtonRef.current?.focus();
      }
      triggerButtonRef.current = null;
    }
  }, [profileToDelete]);

  // Close context menu on outside click or Escape
  useEffect(() => {
    const handleClickOutside = (e: MouseEvent) => {
      if (menuContainerRef.current && !menuContainerRef.current.contains(e.target as Node)) {
        setMenuOpenProfileId(null);
        setMenuOpenFolder(null);
        setMoveMenuProfileId(null);
      }
      // Document-level listener: a `fixed` backdrop would be confined to the sidebar,
      // whose backdrop-filter makes it the containing block of fixed descendants.
      if (languageMenuRef.current && !languageMenuRef.current.contains(e.target as Node)) {
        setLanguageMenuOpen(false);
      }
    };

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setMenuOpenProfileId(null);
        setMenuOpenFolder(null);
        setMoveMenuProfileId(null);
        setProfileToDelete(null);
        setFolderDialog(null);
        setLanguageMenuOpen(false);
      }
    };

    document.addEventListener('mousedown', handleClickOutside);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('mousedown', handleClickOutside);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, []);

  const toggleProfileMenu = (id: string, isOpen: boolean) => {
    setMenuOpenFolder(null);
    setMoveMenuProfileId(null);
    setMenuOpenProfileId(isOpen ? null : id);
  };

  const renderProfile = (profile: ConnectionProfile, inFolder = false) => {
    const currentFolder = normalizeFolderName(profile.folder);
    const isMoveMenuOpen = moveMenuProfileId === profile.id;
    const isActive = profile.id === activeProfileId;
    const isThisConnecting = isActive && isConnecting;
    const isMenuOpen = menuOpenProfileId === profile.id;
    const actions = profileActions(profile);
    const isOrphan = isOrphanProfile(profile);
    const isShared = isSharedProfile(profile);

    return (
      <div key={profile.id} className={`relative ${inFolder ? 'pl-3' : ''}`}>
        <div
          onClick={() => {
            // Orphan entries are blocked: they can only be deleted.
            if (actions.canConnect) setActiveProfile(profile.id);
            else toggleProfileMenu(profile.id, isMenuOpen);
          }}
          title={
            isOrphan
              ? t('profiles.orphanMessage')
              : isShared
                ? [
                    t('profiles.sharedTitle', { source: profile.sharedSource }),
                    ...(profile.overriddenFields?.length
                      ? [t('profiles.customizedFields', { fields: profile.overriddenFields.join(', ') })]
                      : []),
                  ].join('\n')
                : undefined
          }
          onContextMenu={(e) => {
            e.preventDefault();
            e.stopPropagation();
            toggleProfileMenu(profile.id, isMenuOpen);
          }}
          className={`w-full group px-2.5 py-2 rounded-md flex items-center justify-between text-xs cursor-pointer transition-all ${
            isOrphan
              ? 'opacity-60 text-fg-subtle hover:bg-surface-hover'
              : isActive
              ? 'bg-surface-active text-fg font-medium shadow-sm border border-border-light'
              : 'text-fg-muted hover:bg-surface-hover hover:text-fg'
          }`}
        >
          <div className="flex items-center gap-2.5 min-w-0 flex-1">
            {profile.type === 'k8s' ? (
              <Boxes
                className={`w-4 h-4 flex-shrink-0 ${
                  isActive ? 'text-violet-500 dark:text-violet-400' : 'text-fg-subtle group-hover:text-violet-500 dark:group-hover:text-violet-400/80'
                }`}
              />
            ) : profile.type === 's3' ? (
              <Cloud
                className={`w-4 h-4 flex-shrink-0 ${
                  isActive ? 'text-amber-500 dark:text-amber-400' : 'text-fg-subtle group-hover:text-amber-500 dark:group-hover:text-amber-400/80'
                }`}
              />
            ) : (
              <Server
                className={`w-4 h-4 flex-shrink-0 ${
                  isActive ? 'text-sky-500 dark:text-sky-400' : 'text-fg-subtle group-hover:text-sky-500 dark:group-hover:text-sky-400/80'
                }`}
              />
            )}
            <div className="min-w-0 flex-1">
              <div className={`truncate leading-tight flex items-center gap-1 ${isOrphan ? 'line-through' : ''}`}>
                {isShared && (
                  <GitBranch
                    aria-label={t('profiles.shared')}
                    className={`w-3 h-3 flex-shrink-0 ${profile.overriddenFields?.length ? 'text-indigo-500 dark:text-indigo-400' : 'text-fg-subtle'}`}
                  />
                )}
                <span className="truncate">{profile.name}</span>
              </div>
              <div className={`text-[10px] truncate mt-0.5 font-mono ${isOrphan ? 'text-red-600 dark:text-red-400' : 'text-fg-subtle'}`}>
                {isOrphan
                  ? t('profiles.orphanSubtitle')
                  : profile.type === 'k8s'
                    ? [profile.kubeContext || t('profiles.currentContext'), profile.namespace].filter(Boolean).join(' / ')
                    : profile.allBuckets ? t('profiles.allBuckets') : profile.bucket || profile.host || 'orbit-storage'}
              </div>
            </div>
          </div>

          {/* Protocol badge & Status indicator & Options menu button */}
          <div className="flex items-center gap-1 flex-shrink-0 ml-1.5">
            <span
              className={`text-[9px] px-1.5 py-0.5 rounded font-mono font-semibold uppercase tracking-wider ${
                profile.type === 'k8s'
                  ? 'bg-violet-500/10 text-violet-700 dark:text-violet-400/90 border border-violet-500/25 dark:border-violet-500/20'
                  : profile.type === 's3'
                  ? 'bg-amber-500/10 text-amber-700 dark:text-amber-400/90 border border-amber-500/25 dark:border-amber-500/20'
                  : 'bg-sky-500/10 text-sky-700 dark:text-sky-400/90 border border-sky-500/25 dark:border-sky-500/20'
              }`}
            >
              {profile.type}
            </span>

            {isOrphan && (
              <AlertTriangle aria-label={t('profiles.orphan')} className="w-3 h-3 text-red-500 dark:text-red-400" />
            )}

            {isThisConnecting ? (
              <Loader2 className="w-2.5 h-2.5 animate-spin text-sky-500 dark:text-sky-400" />
            ) : profile.status === 'connected' ? (
              <span className="w-1.5 h-1.5 rounded-full bg-emerald-500 dark:bg-emerald-400 shadow-[0_0_6px_rgba(52,211,153,0.8)]" />
            ) : profile.status === 'error' ? (
              <span className="w-1.5 h-1.5 rounded-full bg-red-500 dark:bg-red-400 shadow-[0_0_6px_rgba(248,113,113,0.8)]" />
            ) : null}

            {/* 3-dots action button */}
            <button
              ref={(el) => {
                if (el) {
                  optionsButtonsRef.current.set(profile.id, el);
                } else {
                  optionsButtonsRef.current.delete(profile.id);
                }
              }}
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                toggleProfileMenu(profile.id, isMenuOpen);
              }}
              className={`p-1 rounded hover:bg-fill-hover text-fg-muted hover:text-fg transition-all focus:opacity-100 focus:outline-none focus:ring-1 focus:ring-border-light ${
                isMenuOpen ? 'opacity-100 bg-fill-hover text-fg' : 'opacity-0 group-hover:opacity-100'
              }`}
              title={t('profiles.options')}
            >
              <MoreVertical className="w-3.5 h-3.5" />
            </button>
          </div>
        </div>

        {/* Dropdown context menu */}
        {isMenuOpen && (
          <div
            onClick={(e) => e.stopPropagation()}
            className="absolute right-1 top-full mt-1 z-50 w-48 bg-surface-elevated border border-border-light rounded-lg shadow-2xl py-1 text-xs text-fg-secondary animate-in fade-in duration-100"
          >
            {profile.status === 'connected' ? (
              <button
                type="button"
                onClick={async () => {
                  setMenuOpenProfileId(null);
                  if (await confirmCloseLocalEdits(profile.id)) {
                    disconnectProfile(profile.id);
                  }
                }}
                className="w-full flex items-center gap-2 px-3 py-1.5 hover:bg-fill-hover text-amber-600 dark:text-amber-300 transition-colors"
              >
                <Power className="w-3.5 h-3.5 text-amber-500 dark:text-amber-400" />
                <span>{t('profiles.disconnect')}</span>
              </button>
            ) : actions.canConnect && (
              <button
                type="button"
                onClick={() => {
                  setMenuOpenProfileId(null);
                  connectProfile(profile.id);
                }}
                className="w-full flex items-center gap-2 px-3 py-1.5 hover:bg-fill-hover text-emerald-600 dark:text-emerald-300 transition-colors"
              >
                <Play className="w-3.5 h-3.5 text-emerald-500 dark:text-emerald-400" />
                <span>{t('profiles.connect')}</span>
              </button>
            )}

            {actions.canEdit && (
              <button
                type="button"
                onClick={() => {
                  setMenuOpenProfileId(null);
                  setEditingProfile(profile);
                }}
                className="w-full flex items-center gap-2 px-3 py-1.5 hover:bg-fill-hover hover:text-fg transition-colors"
              >
                <Pencil className="w-3.5 h-3.5 text-sky-500 dark:text-sky-400" />
                <span>{isShared ? t('profiles.customize') : t('profiles.edit')}</span>
              </button>
            )}

            {actions.canDuplicate && (
              <button
                type="button"
                onClick={() => {
                  setMenuOpenProfileId(null);
                  setDuplicatingProfile(profile);
                }}
                className="w-full flex items-center gap-2 px-3 py-1.5 hover:bg-fill-hover hover:text-fg transition-colors"
              >
                <Copy className="w-3.5 h-3.5 text-indigo-500 dark:text-indigo-400" />
                <span>{t('profiles.duplicate')}</span>
              </button>
            )}

            {actions.canReset && (
              <button
                type="button"
                onClick={async () => {
                  setMenuOpenProfileId(null);
                  try {
                    await resetProfileOverride(profile.id);
                  } catch (err) {
                    console.error('Failed to reset profile override:', err);
                  }
                }}
                className="w-full flex items-center gap-2 px-3 py-1.5 hover:bg-fill-hover hover:text-fg transition-colors"
              >
                <RotateCcw className="w-3.5 h-3.5 text-indigo-500 dark:text-indigo-400" />
                <span>{t('profiles.reset')}</span>
              </button>
            )}

            {actions.canEdit && (
              <>
                <button
                  type="button"
                  aria-expanded={isMoveMenuOpen}
                  onClick={() => setMoveMenuProfileId(isMoveMenuOpen ? null : profile.id)}
                  className="w-full flex items-center gap-2 px-3 py-1.5 hover:bg-fill-hover hover:text-fg transition-colors"
                >
                  <FolderInput className="w-3.5 h-3.5 text-violet-500 dark:text-violet-400" />
                  <span className="flex-1 text-left">{t('profiles.moveTo')}</span>
                  <ChevronRight className={`w-3 h-3 text-fg-subtle transition-transform ${isMoveMenuOpen ? 'rotate-90' : ''}`} />
                </button>
                {isMoveMenuOpen && (
                  <div className="mx-1 mb-1 rounded-md bg-fill-subtle border border-border-subtle py-0.5 max-h-48 overflow-y-auto">
                    {existingFolders.map((f) => {
                      const isCurrent = currentFolder !== undefined && folderKey(f) === folderKey(currentFolder);
                      return (
                        <button
                          key={f}
                          type="button"
                          disabled={isCurrent}
                          onClick={() => moveProfiles([profile.id], f)}
                          className="w-full flex items-center gap-2 px-2.5 py-1 hover:bg-fill-hover hover:text-fg disabled:opacity-60 disabled:hover:bg-transparent transition-colors"
                        >
                          {isCurrent ? (
                            <Check className="w-3 h-3 text-fg-muted flex-shrink-0" />
                          ) : (
                            <Folder className="w-3 h-3 text-fg-subtle flex-shrink-0" />
                          )}
                          <span className="truncate">{f}</span>
                        </button>
                      );
                    })}
                    {currentFolder && (
                      <button
                        type="button"
                        onClick={() => moveProfiles([profile.id], undefined)}
                        className="w-full flex items-center gap-2 px-2.5 py-1 hover:bg-fill-hover hover:text-fg transition-colors"
                      >
                        <FolderMinus className="w-3 h-3 text-fg-subtle flex-shrink-0" />
                        <span className="truncate">{t('profiles.noFolder')}</span>
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => openFolderDialog({ mode: 'create', profileIds: [profile.id] })}
                      className="w-full flex items-center gap-2 px-2.5 py-1 hover:bg-fill-hover hover:text-fg transition-colors"
                    >
                      <FolderPlus className="w-3 h-3 text-indigo-500 dark:text-indigo-400 flex-shrink-0" />
                      <span className="truncate">{t('profiles.newFolder')}</span>
                    </button>
                  </div>
                )}
              </>
            )}

            {isOrphan && (
              <p className="px-3 py-1.5 text-[11px] text-red-600 dark:text-red-400 leading-snug">
                {t('profiles.orphanMessage')}
              </p>
            )}

            {actions.canDelete && (
              <>
                {!isOrphan && <div className="my-1 border-t border-border-subtle" />}

                <button
                  type="button"
                  onClick={() => {
                    triggerButtonRef.current = optionsButtonsRef.current.get(profile.id) || null;
                    setMenuOpenProfileId(null);
                    setProfileToDelete(profile);
                  }}
                  className="w-full flex items-center gap-2 px-3 py-1.5 hover:bg-red-500/10 text-red-600 dark:text-red-400 hover:text-red-700 dark:hover:text-red-300 transition-colors"
                >
                  <Trash2 className="w-3.5 h-3.5 text-red-500 dark:text-red-400" />
                  <span>{t('profiles.delete')}</span>
                </button>
              </>
            )}
          </div>
        )}
      </div>
    );
  };

  const renderFolder = (folder: ProfileFolder<ConnectionProfile>) => {
    const key = folderKey(folder.name);
    const isCollapsed = collapsedFolders.has(key);
    const isMenuOpen = menuOpenFolder === key;
    const connectedCount = folder.profiles.filter((p) => p.status === 'connected').length;
    const containsActive = folder.profiles.some((p) => p.id === activeProfileId);
    const movable = folder.profiles.filter((p) => profileActions(p).canEdit);

    return (
      <div key={`folder:${key}`} className="pt-0.5">
        <div className="relative">
          <div
            onContextMenu={(e) => {
              e.preventDefault();
              e.stopPropagation();
              setMenuOpenProfileId(null);
              setMoveMenuProfileId(null);
              setMenuOpenFolder(isMenuOpen ? null : key);
            }}
            className="group flex items-center rounded-md text-fg-muted hover:bg-surface-hover hover:text-fg transition-colors"
          >
            <button
              type="button"
              aria-expanded={!isCollapsed}
              onClick={() => toggleFolder(folder.name)}
              title={folder.name}
              className="flex-1 min-w-0 flex items-center gap-1.5 px-1.5 py-1.5 text-xs focus:outline-none focus-visible:ring-1 focus-visible:ring-border-light rounded-md"
            >
              <ChevronRight
                className={`w-3 h-3 flex-shrink-0 text-fg-subtle transition-transform ${isCollapsed ? '' : 'rotate-90'}`}
              />
              <Folder
                className={`w-3.5 h-3.5 flex-shrink-0 ${containsActive && isCollapsed ? 'text-indigo-500 dark:text-indigo-400' : 'text-fg-subtle'}`}
              />
              <span className="truncate font-medium">{folder.name}</span>
              <span className="text-[10px] text-fg-subtle font-mono flex-shrink-0">{folder.profiles.length}</span>
              {isCollapsed && connectedCount > 0 && (
                <span
                  aria-label={t('folders.activeConnections', { count: connectedCount })}
                  className="w-1.5 h-1.5 rounded-full bg-emerald-500 dark:bg-emerald-400 flex-shrink-0"
                />
              )}
            </button>
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                setMenuOpenProfileId(null);
                setMoveMenuProfileId(null);
                setMenuOpenFolder(isMenuOpen ? null : key);
              }}
              className={`p-1 mr-1 rounded hover:bg-fill-hover text-fg-muted hover:text-fg transition-all focus:opacity-100 focus:outline-none focus:ring-1 focus:ring-border-light ${
                isMenuOpen ? 'opacity-100 bg-fill-hover text-fg' : 'opacity-0 group-hover:opacity-100'
              }`}
              title={t('folders.options')}
            >
              <MoreVertical className="w-3.5 h-3.5" />
            </button>
          </div>

          {isMenuOpen && (
            <div
              onClick={(e) => e.stopPropagation()}
              className="absolute right-1 top-full mt-1 z-50 w-48 bg-surface-elevated border border-border-light rounded-lg shadow-2xl py-1 text-xs text-fg-secondary animate-in fade-in duration-100"
            >
              <button
                type="button"
                onClick={() => {
                  closeMenus();
                  openNewConnectionInFolder(folder.name);
                }}
                className="w-full flex items-center gap-2 px-3 py-1.5 hover:bg-fill-hover hover:text-fg transition-colors"
              >
                <Plus className="w-3.5 h-3.5 text-emerald-500 dark:text-emerald-400" />
                <span>{t('folders.newConnectionHere')}</span>
              </button>
              {movable.length > 0 && (
                <>
                  <button
                    type="button"
                    onClick={() => openFolderDialog({ mode: 'rename', folder: folder.name })}
                    className="w-full flex items-center gap-2 px-3 py-1.5 hover:bg-fill-hover hover:text-fg transition-colors"
                  >
                    <Pencil className="w-3.5 h-3.5 text-sky-500 dark:text-sky-400" />
                    <span>{t('folders.rename')}</span>
                  </button>
                  <div className="my-1 border-t border-border-subtle" />
                  <button
                    type="button"
                    onClick={() => moveProfiles(movable.map((p) => p.id), undefined)}
                    title={t('folders.removeHint')}
                    className="w-full flex items-center gap-2 px-3 py-1.5 hover:bg-fill-hover hover:text-fg transition-colors"
                  >
                    <FolderMinus className="w-3.5 h-3.5 text-amber-500 dark:text-amber-400" />
                    <span>{t('folders.remove')}</span>
                  </button>
                </>
              )}
            </div>
          )}
        </div>

        {!isCollapsed && <div className="space-y-0.5 mt-0.5">{folder.profiles.map((p) => renderProfile(p, true))}</div>}
      </div>
    );
  };

  return (
    <aside className="w-60 min-w-[240px] max-w-[240px] h-full flex flex-col bg-surface/80 backdrop-blur-2xl border-r border-border-subtle select-none">
      {/* Top draggable titlebar area (leaves room for the macOS traffic lights) */}
      <div
        data-tauri-drag-region
        className="h-11 flex-shrink-0 flex items-center px-4"
      >
        <span className={`text-[11px] font-semibold text-fg-subtle uppercase tracking-wider pointer-events-none ${IS_MAC ? 'pl-16' : ''}`}>
          Orbit
        </span>
      </div>

      {/* Profiles list header */}
      <div className="px-3 pt-2 pb-1 flex items-center justify-between">
        <span className="text-[11px] font-medium text-fg-muted uppercase tracking-wider">
          {t('sidebar.connections')}
        </span>
        <button
          onClick={() => setNewConnectionModalOpen(true)}
          className="p-1 rounded hover:bg-fill-hover text-fg-muted hover:text-fg transition-colors"
          title={t('sidebar.newConnection')}
        >
          <Plus className="w-3.5 h-3.5" />
        </button>
      </div>

      {/* Profiles list */}
      <div ref={menuContainerRef} className="flex-1 overflow-y-auto px-2 space-y-0.5 relative">
        {profiles.length === 0 ? (
          <div className="h-44 flex flex-col items-center justify-center text-center px-3 py-6">
            <div className="w-10 h-10 rounded-full bg-fill-subtle border border-border-subtle flex items-center justify-center mb-2.5">
              <Server className="w-5 h-5 text-fg-subtle" />
            </div>
            <p className="text-xs font-medium text-fg-secondary">{t('sidebar.emptyTitle')}</p>
            <p className="text-[11px] text-fg-subtle mt-1 mb-3 leading-relaxed">
              {t('sidebar.emptyHint')}
            </p>
            <div className="flex items-center gap-2">
              <button
                onClick={() => setNewConnectionModalOpen(true)}
                className="px-3 py-1.5 rounded-md bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-medium shadow-sm transition-all flex items-center gap-1.5"
              >
                <Plus className="w-3.5 h-3.5" />
                <span>{t('actions.add')}</span>
              </button>
              <button
                type="button"
                onClick={() => setImportModalOpen(true)}
                className="px-2.5 py-1.5 rounded-md bg-fill-subtle hover:bg-fill-hover text-fg-secondary text-xs font-medium border border-border-subtle transition-all flex items-center gap-1.5"
                title={t('sidebar.importHint')}
              >
                <Upload className="w-3.5 h-3.5 text-fg-muted" />
                <span>{t('actions.import')}</span>
              </button>
            </div>
          </div>
        ) : (
          <>
            {groupedProfiles.folders.map(renderFolder)}
            {groupedProfiles.ungrouped.map((p) => renderProfile(p))}
          </>
        )}
      </div>

      {/* Bottom actions */}
      <div className="p-3 border-t border-border-subtle bg-surface-muted/50 flex flex-col gap-1.5">
        <button
          ref={newConnectionButtonRef}
          onClick={() => setNewConnectionModalOpen(true)}
          className="w-full flex items-center justify-center gap-1.5 py-1.5 px-3 rounded-md bg-fill-subtle hover:bg-fill-hover text-xs font-medium text-fg-secondary hover:text-fg border border-border-subtle transition-all"
        >
          <Plus className="w-3.5 h-3.5" />
          <span>{t('sidebar.newConnection')}</span>
        </button>

        <div className="flex items-center gap-1 pt-1">
          <button
            onClick={() => setExportModalOpen(true)}
            className="flex-1 flex items-center justify-center gap-1 py-1 px-1.5 rounded text-[11px] text-fg-muted hover:text-fg hover:bg-fill-subtle transition-colors"
            title={t('sidebar.exportTitle')}
          >
            <Download className="w-3 h-3" />
            <span>{t('actions.export')}</span>
          </button>
          <button
            onClick={() => setSharedSourcesModalOpen(true)}
            className="flex-1 flex items-center justify-center gap-1 py-1 px-1.5 rounded text-[11px] text-fg-muted hover:text-fg hover:bg-fill-subtle transition-colors"
            title={t('sidebar.sourcesTitle')}
          >
            <GitBranch className="w-3 h-3" />
            <span>{t('sidebar.sources')}</span>
          </button>
          <button
            onClick={() => setImportModalOpen(true)}
            className="flex-1 flex items-center justify-center gap-1 py-1 px-1.5 rounded text-[11px] text-fg-muted hover:text-fg hover:bg-fill-subtle transition-colors"
            title={t('sidebar.importTitle')}
          >
            <Upload className="w-3 h-3" />
            <span>{t('actions.import')}</span>
          </button>
          <div className="flex items-center text-[10px] text-fg-subtle px-1" title={t('sidebar.keychainEnabled')}>
            <ShieldCheck className="w-3.5 h-3.5 text-fg-subtle" />
          </div>
        </div>

        <div className="relative pt-1.5 mt-0.5 border-t border-border-subtle flex items-center justify-between text-[11px] text-fg-subtle">
          <button
            type="button"
            onClick={() => checkForUpdates(true)}
            className="flex items-center gap-1.5 hover:text-fg-secondary transition-colors group"
            title={t('updates.check')}
          >
            <Rocket className="w-3 h-3 text-fg-subtle group-hover:text-indigo-500 dark:group-hover:text-indigo-400 transition-colors" />
            <span className="font-mono">v{availableUpdate?.current_version || APP_VERSION}</span>
          </button>

          <div className="flex items-center gap-1">
          <button
            type="button"
            onClick={() => setNetworkSettingsModalOpen(true)}
            aria-label={t('sidebar.networkTitle')}
            title={t('sidebar.networkTitle')}
            className="p-1 rounded-md hover:bg-fill-hover hover:text-fg-secondary transition-colors"
          >
            <Globe className="w-3 h-3" />
          </button>
          {/* Hidden while the UI language is locked (partial translation). */}
          {LOCKED_LANGUAGE === null && (
          /* Not `relative`: the menu anchors to the footer row so it stays inside the sidebar. */
          <div ref={languageMenuRef}>
            <button
              type="button"
              onClick={() => setLanguageMenuOpen((open) => !open)}
              aria-haspopup="menu"
              aria-expanded={isLanguageMenuOpen}
              aria-label={t('language.groupLabel')}
              title={t('language.groupLabel')}
              className="flex items-center gap-1 px-1.5 py-1 rounded-md hover:bg-fill-hover hover:text-fg-secondary transition-colors"
            >
              <Languages className="w-3 h-3" />
              <span className="text-[10px] font-semibold uppercase leading-none">{resolvedLanguage}</span>
            </button>
            {isLanguageMenuOpen && (
                <div
                  role="menu"
                  aria-label={t('language.groupLabel')}
                  className="absolute right-0 bottom-full mb-1.5 z-20 w-44 py-1 rounded-xl bg-surface-elevated border border-border-light shadow-2xl"
                >
                  {LANGUAGE_OPTIONS.map((value) => {
                    const selected = language === value;
                    return (
                      <button
                        key={value}
                        type="button"
                        role="menuitemradio"
                        aria-checked={selected}
                        onClick={() => {
                          setLanguage(value);
                          setLanguageMenuOpen(false);
                        }}
                        className={`w-full flex items-center justify-between gap-2 text-left px-3 py-1.5 text-xs hover:bg-fill-hover transition-colors ${
                          selected ? 'text-fg' : 'text-fg-secondary'
                        }`}
                      >
                        <span>{t(`language.${value}`)}</span>
                        {selected && <Check className="w-3.5 h-3.5 text-indigo-500 dark:text-indigo-400" />}
                      </button>
                    );
                  })}
                </div>
            )}
          </div>
          )}

          <div
            role="radiogroup"
            aria-label={t('theme.groupLabel')}
            className="flex items-center gap-0.5 p-0.5 rounded-md bg-fill-subtle border border-border-subtle"
          >
            {THEME_OPTIONS.map(({ value, Icon }) => {
              const selected = theme === value;
              const label = t(`theme.${value}`);
              return (
                <button
                  key={value}
                  type="button"
                  role="radio"
                  aria-checked={selected}
                  aria-label={label}
                  title={label}
                  onClick={() => setTheme(value)}
                  className={`p-1 rounded transition-all ${
                    selected
                      ? 'bg-surface-elevated text-fg shadow-sm'
                      : 'text-fg-muted hover:text-fg'
                  }`}
                >
                  <Icon className="w-3 h-3" />
                </button>
              );
            })}
          </div>
          </div>
        </div>
      </div>

      {/* Modal Confirmation Suppression Profil */}
      {profileToDelete && createPortal(
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="delete-profile-dialog-title"
          className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/60 backdrop-blur-sm animate-in fade-in duration-150"
          onKeyDown={(e) => {
            if (e.key === 'Tab') {
              if (e.shiftKey) {
                if (document.activeElement === cancelButtonRef.current) {
                  e.preventDefault();
                  confirmButtonRef.current?.focus();
                }
              } else {
                if (document.activeElement === confirmButtonRef.current) {
                  e.preventDefault();
                  cancelButtonRef.current?.focus();
                }
              }
            }
          }}
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="w-full max-w-sm bg-surface-elevated border border-red-500/30 rounded-xl shadow-2xl p-5 text-fg-secondary"
          >
            <div className="flex items-center gap-3 mb-3">
              <div className="w-10 h-10 rounded-full bg-red-500/10 border border-red-500/20 flex items-center justify-center text-red-500 dark:text-red-400 flex-shrink-0">
                <Trash2 className="w-5 h-5" />
              </div>
              <div className="min-w-0">
                <h3 id="delete-profile-dialog-title" className="text-sm font-semibold text-fg">
                  {t('profiles.deleteTitle')}
                </h3>
                <p className="text-xs text-fg-muted truncate max-w-[220px] font-mono mt-0.5">
                  {profileToDelete.name}
                </p>
              </div>
            </div>

            <p className="text-xs text-fg-muted mb-4 bg-fill-subtle p-2.5 rounded-lg border border-border-subtle">
              {profileToDelete.orphan
                ? t('profiles.deleteOrphanBody')
                : t('profiles.deleteBody')}
            </p>

            <div className="flex items-center justify-end gap-2">
              <button
                ref={cancelButtonRef}
                type="button"
                onClick={() => setProfileToDelete(null)}
                className="px-3 py-1.5 rounded-md hover:bg-fill-hover text-xs text-fg-muted hover:text-fg transition-colors"
              >
                {t('actions.cancel')}
              </button>
              <button
                ref={confirmButtonRef}
                type="button"
                onClick={async () => {
                  const target = profileToDelete;
                  triggerButtonRef.current = null;
                  setProfileToDelete(null);
                  await deleteProfile(target.id);
                  newConnectionButtonRef.current?.focus();
                }}
                className="px-3.5 py-1.5 rounded-md bg-red-600 hover:bg-red-500 text-white text-xs font-medium transition-colors flex items-center gap-1.5 shadow-sm shadow-red-500/20 dark:shadow-red-900/50"
              >
                <Trash2 className="w-3.5 h-3.5" />
                <span>{t('actions.delete')}</span>
              </button>
            </div>
          </div>
        </div>,
        document.body
      )}

      {/* Folder name dialog (create / rename) */}
      {folderDialog && createPortal(
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="folder-dialog-title"
          onKeyDown={trapFolderDialogFocus}
          className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/60 backdrop-blur-sm animate-in fade-in duration-150"
          onMouseDown={(e) => {
            if (e.target === e.currentTarget) setFolderDialog(null);
          }}
        >
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void submitFolderDialog();
            }}
            className="w-full max-w-sm bg-surface-elevated border border-border-light rounded-xl shadow-2xl p-5 text-fg-secondary"
          >
            <div className="flex items-center gap-3 mb-3">
              <div className="w-10 h-10 rounded-full bg-indigo-500/10 border border-indigo-500/20 flex items-center justify-center text-indigo-500 dark:text-indigo-400 flex-shrink-0">
                {folderDialog.mode === 'rename' ? <Pencil className="w-5 h-5" /> : <FolderPlus className="w-5 h-5" />}
              </div>
              <h3 id="folder-dialog-title" className="text-sm font-semibold text-fg">
                {folderDialog.mode === 'rename' ? t('folders.renameTitle') : t('folders.createTitle')}
              </h3>
            </div>

            <input
              ref={folderInputRef}
              type="text"
              aria-label={t('folders.nameLabel')}
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
              maxLength={MAX_FOLDER_NAME_LENGTH}
              value={folderDialogName}
              onChange={(e) => {
                setFolderDialogName(e.target.value);
                setFolderDialogError(null);
              }}
              placeholder={t('folders.namePlaceholder')}
              className="w-full bg-surface-muted border border-border-light rounded-md px-3 py-1.5 text-xs text-fg placeholder-fg-subtle focus:outline-none focus:border-indigo-500/50"
            />
            {folderDialog.mode === 'rename' && (
              <p className="text-[11px] text-fg-subtle mt-1.5">
                {t('folders.mergeHint')}
              </p>
            )}
            {folderDialogError && (
              <p role="alert" className="text-[11px] text-red-600 dark:text-red-400 mt-1.5">
                {folderDialogError}
              </p>
            )}

            <div className="flex items-center justify-end gap-2 mt-4">
              <button
                type="button"
                onClick={() => setFolderDialog(null)}
                className="px-3 py-1.5 rounded-md hover:bg-fill-hover text-xs text-fg-muted hover:text-fg transition-colors"
              >
                {t('actions.cancel')}
              </button>
              <button
                type="submit"
                disabled={folderDialogBusy}
                className="px-3.5 py-1.5 rounded-md bg-indigo-600 hover:bg-indigo-500 disabled:opacity-60 text-white text-xs font-medium transition-colors flex items-center gap-1.5 shadow-sm"
              >
                {folderDialogBusy && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                <span>{folderDialog.mode === 'rename' ? t('actions.rename') : t('folders.createAndMove')}</span>
              </button>
            </div>
          </form>
        </div>,
        document.body
      )}
    </aside>
  );
};
