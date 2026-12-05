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
} from 'lucide-react';
import type { ThemePreference } from '../../lib/theme';
import { ORPHAN_PROFILE_MESSAGE, isOrphanProfile, isSharedProfile, profileActions } from '../../lib/profileSharing';

const THEME_OPTIONS: { value: ThemePreference; label: string; Icon: React.ComponentType<{ className?: string }> }[] = [
  { value: 'light', label: 'Thème clair', Icon: Sun },
  { value: 'dark', label: 'Thème sombre', Icon: Moon },
  { value: 'system', label: 'Thème système', Icon: Monitor },
];

export const Sidebar: React.FC = () => {
  const {
    profiles,
    activeProfileId,
    setActiveProfile,
    deleteProfile,
    resetProfileOverride,
    setSharedSourcesModalOpen,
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
  } = useOrbitStore();

  const [menuOpenProfileId, setMenuOpenProfileId] = useState<string | null>(null);
  const [profileToDelete, setProfileToDelete] = useState<ConnectionProfile | null>(null);
  const menuContainerRef = useRef<HTMLDivElement>(null);
  const optionsButtonsRef = useRef<Map<string, HTMLButtonElement>>(new Map());
  const triggerButtonRef = useRef<HTMLElement | null>(null);
  const newConnectionButtonRef = useRef<HTMLButtonElement>(null);
  const cancelButtonRef = useRef<HTMLButtonElement>(null);
  const confirmButtonRef = useRef<HTMLButtonElement>(null);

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
      }
    };

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setMenuOpenProfileId(null);
        setProfileToDelete(null);
      }
    };

    document.addEventListener('mousedown', handleClickOutside);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('mousedown', handleClickOutside);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, []);

  return (
    <aside className="w-60 min-w-[240px] max-w-[240px] h-full flex flex-col bg-surface/80 backdrop-blur-2xl border-r border-border-subtle select-none">
      {/* Top draggable titlebar area for macOS */}
      <div
        data-tauri-drag-region
        className="h-11 flex-shrink-0 flex items-center px-4"
      >
        <span className="text-[11px] font-semibold text-fg-subtle uppercase tracking-wider pl-16 pointer-events-none">
          Orbit
        </span>
      </div>

      {/* Profiles list header */}
      <div className="px-3 pt-2 pb-1 flex items-center justify-between">
        <span className="text-[11px] font-medium text-fg-muted uppercase tracking-wider">
          Connexions
        </span>
        <button
          onClick={() => setNewConnectionModalOpen(true)}
          className="p-1 rounded hover:bg-fill-hover text-fg-muted hover:text-fg transition-colors"
          title="Nouvelle connexion"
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
            <p className="text-xs font-medium text-fg-secondary">Aucune connexion</p>
            <p className="text-[11px] text-fg-subtle mt-1 mb-3 leading-relaxed">
              Ajoutez votre premier serveur SFTP ou bucket S3.
            </p>
            <div className="flex items-center gap-2">
              <button
                onClick={() => setNewConnectionModalOpen(true)}
                className="px-3 py-1.5 rounded-md bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-medium shadow-sm transition-all flex items-center gap-1.5"
              >
                <Plus className="w-3.5 h-3.5" />
                <span>Ajouter</span>
              </button>
              <button
                type="button"
                onClick={() => setImportModalOpen(true)}
                className="px-2.5 py-1.5 rounded-md bg-fill-subtle hover:bg-fill-hover text-fg-secondary text-xs font-medium border border-border-subtle transition-all flex items-center gap-1.5"
                title="Importer depuis ~/.ssh/config ou JSON"
              >
                <Upload className="w-3.5 h-3.5 text-fg-muted" />
                <span>Importer</span>
              </button>
            </div>
          </div>
        ) : (
          profiles.map((profile) => {
            const isActive = profile.id === activeProfileId;
            const isThisConnecting = isActive && isConnecting;
            const isMenuOpen = menuOpenProfileId === profile.id;
            const actions = profileActions(profile);
            const isOrphan = isOrphanProfile(profile);
            const isShared = isSharedProfile(profile);

            return (
              <div key={profile.id} className="relative">
                <div
                  onClick={() => {
                    // Orphan entries are blocked: they can only be deleted.
                    if (actions.canConnect) setActiveProfile(profile.id);
                    else setMenuOpenProfileId(isMenuOpen ? null : profile.id);
                  }}
                  title={
                    isOrphan
                      ? ORPHAN_PROFILE_MESSAGE
                      : isShared
                        ? `Profil partagé : ${profile.sharedSource}${profile.overriddenFields?.length ? `\nPersonnalisé : ${profile.overriddenFields.join(', ')}` : ''}`
                        : undefined
                  }
                  onContextMenu={(e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    setMenuOpenProfileId(isMenuOpen ? null : profile.id);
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
                    {profile.type === 's3' ? (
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
                            aria-label="Profil partagé"
                            className={`w-3 h-3 flex-shrink-0 ${profile.overriddenFields?.length ? 'text-indigo-500 dark:text-indigo-400' : 'text-fg-subtle'}`}
                          />
                        )}
                        <span className="truncate">{profile.name}</span>
                      </div>
                      <div className={`text-[10px] truncate mt-0.5 font-mono ${isOrphan ? 'text-red-600 dark:text-red-400' : 'text-fg-subtle'}`}>
                        {isOrphan
                          ? 'Orphelin : absent de la source'
                          : profile.allBuckets ? 'Tous les buckets' : profile.bucket || profile.host || 'orbit-storage'}
                      </div>
                    </div>
                  </div>

                  {/* Protocol badge & Status indicator & Options menu button */}
                  <div className="flex items-center gap-1 flex-shrink-0 ml-1.5">
                    <span
                      className={`text-[9px] px-1.5 py-0.5 rounded font-mono font-semibold uppercase tracking-wider ${
                        profile.type === 's3'
                          ? 'bg-amber-500/10 text-amber-700 dark:text-amber-400/90 border border-amber-500/25 dark:border-amber-500/20'
                          : 'bg-sky-500/10 text-sky-700 dark:text-sky-400/90 border border-sky-500/25 dark:border-sky-500/20'
                      }`}
                    >
                      {profile.type}
                    </span>

                    {isOrphan && (
                      <AlertTriangle aria-label="Profil orphelin" className="w-3 h-3 text-red-500 dark:text-red-400" />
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
                        setMenuOpenProfileId(isMenuOpen ? null : profile.id);
                      }}
                      className={`p-1 rounded hover:bg-fill-hover text-fg-muted hover:text-fg transition-all focus:opacity-100 focus:outline-none focus:ring-1 focus:ring-border-light ${
                        isMenuOpen ? 'opacity-100 bg-fill-hover text-fg' : 'opacity-0 group-hover:opacity-100'
                      }`}
                      title="Options de la connexion"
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
                        <span>Déconnecter</span>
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
                        <span>Connecter</span>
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
                        <span>{isShared ? 'Personnaliser...' : 'Modifier...'}</span>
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
                        <span>Dupliquer...</span>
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
                        <span>Réinitialiser</span>
                      </button>
                    )}

                    {isOrphan && (
                      <p className="px-3 py-1.5 text-[11px] text-red-600 dark:text-red-400 leading-snug">
                        {ORPHAN_PROFILE_MESSAGE}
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
                          <span>Supprimer...</span>
                        </button>
                      </>
                    )}
                  </div>
                )}
              </div>
            );
          })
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
          <span>Nouvelle connexion</span>
        </button>

        <div className="flex items-center gap-1 pt-1">
          <button
            onClick={() => setExportModalOpen(true)}
            className="flex-1 flex items-center justify-center gap-1 py-1 px-1.5 rounded text-[11px] text-fg-muted hover:text-fg hover:bg-fill-subtle transition-colors"
            title="Exporter les profils au format JSON"
          >
            <Download className="w-3 h-3" />
            <span>Exporter</span>
          </button>
          <button
            onClick={() => setSharedSourcesModalOpen(true)}
            className="flex-1 flex items-center justify-center gap-1 py-1 px-1.5 rounded text-[11px] text-fg-muted hover:text-fg hover:bg-fill-subtle transition-colors"
            title="Profils partagés (fichier d'un dépôt git...)"
          >
            <GitBranch className="w-3 h-3" />
            <span>Sources</span>
          </button>
          <button
            onClick={() => setImportModalOpen(true)}
            className="flex-1 flex items-center justify-center gap-1 py-1 px-1.5 rounded text-[11px] text-fg-muted hover:text-fg hover:bg-fill-subtle transition-colors"
            title="Importer des profils depuis ~/.ssh/config ou JSON"
          >
            <Upload className="w-3 h-3" />
            <span>Importer</span>
          </button>
          <div className="flex items-center text-[10px] text-fg-subtle px-1" title="Trousseau OS activé">
            <ShieldCheck className="w-3.5 h-3.5 text-fg-subtle" />
          </div>
        </div>

        <div className="pt-1.5 mt-0.5 border-t border-border-subtle flex items-center justify-between text-[11px] text-fg-subtle">
          <button
            type="button"
            onClick={() => checkForUpdates(true)}
            className="flex items-center gap-1.5 hover:text-fg-secondary transition-colors group"
            title="Vérifier les mises à jour"
          >
            <Rocket className="w-3 h-3 text-fg-subtle group-hover:text-indigo-500 dark:group-hover:text-indigo-400 transition-colors" />
            <span className="font-mono">v{availableUpdate?.current_version || APP_VERSION}</span>
          </button>

          <div
            role="radiogroup"
            aria-label="Thème de l'interface"
            className="flex items-center gap-0.5 p-0.5 rounded-md bg-fill-subtle border border-border-subtle"
          >
            {THEME_OPTIONS.map(({ value, label, Icon }) => {
              const selected = theme === value;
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
                  Supprimer la connexion ?
                </h3>
                <p className="text-xs text-fg-muted truncate max-w-[220px] font-mono mt-0.5">
                  {profileToDelete.name}
                </p>
              </div>
            </div>

            <p className="text-xs text-fg-muted mb-4 bg-fill-subtle p-2.5 rounded-lg border border-border-subtle">
              {profileToDelete.orphan
                ? "Ce profil n'existe plus dans sa source partagée. Vos personnalisations locales et les identifiants associés stockés dans le trousseau système seront effacés."
                : 'Êtes-vous sûr de vouloir supprimer ce profil ? Les identifiants associés stockés dans le trousseau système seront également effacés.'}
            </p>

            <div className="flex items-center justify-end gap-2">
              <button
                ref={cancelButtonRef}
                type="button"
                onClick={() => setProfileToDelete(null)}
                className="px-3 py-1.5 rounded-md hover:bg-fill-hover text-xs text-fg-muted hover:text-fg transition-colors"
              >
                Annuler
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
                <span>Supprimer</span>
              </button>
            </div>
          </div>
        </div>,
        document.body
      )}
    </aside>
  );
};
