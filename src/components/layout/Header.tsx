import React, { useRef, useEffect } from 'react';
import { useOrbitFields, useOrbitStore } from '../../store/useOrbitStore';
import { isK8sPodOrBelow, isReadOnlyListing } from '../../lib/k8sPaths';
import {
  ChevronRight,
  Search,
  Columns2,
  ArrowUpDown,
  Folder,
  RefreshCw,
  Loader2,
  AlertCircle,
  FolderPlus,
  Upload,
  X,
  Sparkles,
  ShieldAlert,
  Terminal,
  History,
} from 'lucide-react';
import { open } from '@tauri-apps/plugin-dialog';
import { isTauri } from '../../services/storageApi';
import { LocalEditsIndicator } from '../localEdit/LocalEditsIndicator';
import { useTranslation } from 'react-i18next';
import { ProfileLabelBadge } from '../profiles/ProfileLabel';
import { MOD_KEY } from '../../lib/platform';
import { logger } from '../../lib/logger';

export const Header: React.FC = () => {
  const { t } = useTranslation();
  const {
    currentPath,
    setCurrentPath,
    localPath,
    setLocalPath,
    activePane,
    searchQuery,
    setSearchQuery,
    isDualPane,
    toggleDualPane,
    toggleTransferDrawer,
    toggleHistory,
    isTransferDrawerOpen,
    transferDrawerTab,
    refreshRemote,
    refreshLocal,
    isLoadingFiles,
    isLoadingLocalFiles,
    isConnecting,
    isElevated,
    connectionError,
    clearConnectionError,
    setNewFolderModalOpen,
    availableUpdate,
    setUpdateModalOpen,
    enqueueTransfers,
    openExternalTerminal,
    profiles,
    activeProfileId,
  } = useOrbitFields(
    'currentPath',
    'setCurrentPath',
    'localPath',
    'setLocalPath',
    'activePane',
    'searchQuery',
    'setSearchQuery',
    'isDualPane',
    'toggleDualPane',
    'toggleTransferDrawer',
    'toggleHistory',
    'isTransferDrawerOpen',
    'transferDrawerTab',
    'refreshRemote',
    'refreshLocal',
    'isLoadingFiles',
    'isLoadingLocalFiles',
    'isConnecting',
    'isElevated',
    'connectionError',
    'clearConnectionError',
    'setNewFolderModalOpen',
    'availableUpdate',
    'setUpdateModalOpen',
    'enqueueTransfers',
    'openExternalTerminal',
    'profiles',
    'activeProfileId',
  );

  const activeProfile = profiles.find((p) => p.id === activeProfileId);
  const isSftp = activeProfile?.type === 'sftp';
  // Kubernetes: kubectl shell from a pod or container downwards.
  const canOpenK8sShell = isK8sPodOrBelow(activeProfile, currentPath);
  // Nothing can be created at the root of an all-buckets S3 connection nor above a container.
  const remoteReadOnly = isReadOnlyListing(activeProfile, currentPath);

  const searchInputRef = useRef<HTMLInputElement>(null);

  // Global shortcut Cmd+F / Ctrl+F focus
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'f') {
        e.preventDefault();
        searchInputRef.current?.focus();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, []);

  const isLocalActive = isDualPane && activePane === 'local';
  const activePath = isLocalActive ? localPath || '/' : currentPath;
  const isWindows = activePath.includes('\\');
  const pathSegments = activePath.split(/[/\\]/).filter(Boolean);
  const rootPrefix = isWindows ? activePath.substring(0, 3) : '/';

  const handleBreadcrumbClick = (index: number) => {
    if (isLocalActive) {
      if (index === -1) {
        setLocalPath(rootPrefix);
      } else {
        const separator = isWindows ? '\\' : '/';
        const newPath = isWindows
          ? rootPrefix + pathSegments.slice(0, index + 1).join(separator)
          : '/' + pathSegments.slice(0, index + 1).join('/');
        setLocalPath(newPath);
      }
    } else {
      if (index === -1) {
        setCurrentPath('/');
      } else {
        const newPath = '/' + pathSegments.slice(0, index + 1).join('/');
        setCurrentPath(newPath);
      }
    }
  };

  const handleUploadClick = async () => {
    try {
      if (isTauri()) {
        const selected = await open({
          multiple: true,
          directory: false,
          title: t('header.uploadDialogTitle'),
        });
        if (selected) {
          const filePaths = Array.isArray(selected) ? selected : [selected];
          await enqueueTransfers(
            filePaths.map((filePath) => {
              const fileName = filePath.split(/[/\\]/).pop() || 'file';
              const remoteTarget =
                currentPath === '/'
                  ? `/${fileName}`
                  : `${currentPath.replace(/\/+$/, '')}/${fileName}`;
              return { direction: 'upload' as const, localPath: filePath, remotePath: remoteTarget, fileName };
            })
          );
        }
      }
    } catch (err) {
      logger.error('Failed to open file dialog for upload:', err);
    }
  };

  const activeTransfersCount = useOrbitStore(
    (s) => s.transfers.filter((t) => t.status === 'transferring' || t.status === 'queued').length
  );

  return (
    <header
      data-tauri-drag-region
      className="relative z-30 h-11 flex-shrink-0 flex items-center justify-between border-b border-border-subtle bg-surface/60 backdrop-blur-xl px-4 select-none"
    >
      {/* Left: Breadcrumbs navigation */}
      <div
        data-tauri-drag-region
        className="flex items-center gap-1.5 text-xs text-fg-muted overflow-x-auto no-scrollbar"
      >
        {isDualPane && (
          <span
            className={`px-1.5 py-0.5 rounded text-[10px] font-mono border font-medium ${
              isLocalActive
                ? 'bg-amber-500/10 text-amber-700 dark:text-amber-400 border-amber-500/25 dark:border-amber-500/20'
                : 'bg-indigo-500/10 text-indigo-700 dark:text-indigo-400 border-indigo-500/25 dark:border-indigo-500/20'
            }`}
          >
            {isLocalActive ? t('header.paneLocal') : t('header.paneRemote')}
          </span>
        )}

        {!isDualPane && <ProfileLabelBadge profile={activeProfile} />}

        <button
          onClick={() => handleBreadcrumbClick(-1)}
          className="flex items-center gap-1 px-1.5 py-0.5 rounded hover:bg-fill-hover hover:text-fg transition-colors"
          title={t('header.root')}
        >
          <Folder className="w-3.5 h-3.5 text-fg-muted" />
          <span className="font-mono text-fg-secondary">{rootPrefix}</span>
        </button>

        {pathSegments.map((segment, index) => (
          <React.Fragment key={index}>
            <ChevronRight className="w-3 h-3 text-fg-subtle flex-shrink-0" />
            <button
              onClick={() => handleBreadcrumbClick(index)}
              className={`px-1.5 py-0.5 rounded transition-colors truncate max-w-[120px] font-mono ${
                index === pathSegments.length - 1
                  ? 'text-fg font-medium bg-fill-hover'
                  : 'hover:bg-fill-hover hover:text-fg text-fg-secondary'
              }`}
            >
              {segment}
            </button>
          </React.Fragment>
        ))}

        {/* Loading spinner */}
        {(isLoadingFiles || (isLocalActive && isLoadingLocalFiles) || isConnecting) && (
          <Loader2 className="w-3.5 h-3.5 animate-spin text-sky-500 dark:text-sky-400 ml-1.5 flex-shrink-0" />
        )}

        {/* Elevated Sudo Root badge */}
        {isElevated && !isLocalActive && (
          <div
            role="status"
            aria-label={t('header.elevatedLabel')}
            className="flex items-center gap-1 px-1.5 py-0.5 rounded bg-amber-500/15 border border-amber-500/30 text-amber-700 dark:text-amber-300 text-[10px] font-mono font-medium tracking-wide shadow-sm ml-1.5 flex-shrink-0"
            title={t('header.elevatedTitle')}
          >
            <ShieldAlert className="w-3 h-3 text-amber-500 dark:text-amber-400" />
            <span>ROOT</span>
          </div>
        )}

        {/* Connection error banner */}
        {connectionError && (
          <div
            onClick={clearConnectionError}
            className="flex items-center gap-1.5 px-2 py-0.5 rounded bg-red-500/10 border border-red-500/25 text-red-600 dark:text-red-400 text-[11px] cursor-pointer ml-2 hover:bg-red-500/20 transition-colors"
            title={t('header.dismissError')}
          >
            <AlertCircle className="w-3 h-3 flex-shrink-0" />
            <span className="truncate max-w-[200px]">{connectionError}</span>
          </div>
        )}
      </div>

      {/* Draggable flexible spacer */}
      <div data-tauri-drag-region className="flex-1 h-full min-w-4 self-stretch" />

      {/* Right: Actions, Filter and Dual Pane toggle */}
      <div className="flex items-center gap-2">
        {/* Files opened in a local editor */}
        <LocalEditsIndicator />

        {/* Available update pill */}
        {availableUpdate?.has_update && (
          <button
            type="button"
            onClick={() => setUpdateModalOpen(true)}
            className="flex items-center gap-1 px-2 py-0.5 rounded-full bg-gradient-to-r from-amber-500/15 to-orange-500/15 border border-amber-500/30 text-amber-700 dark:text-amber-300 text-[11px] font-medium hover:bg-amber-500/25 transition-all shadow-sm"
            title={t('header.updateAvailable', { version: availableUpdate.latest_version })}
          >
            <Sparkles className="w-3 h-3 text-amber-500 dark:text-amber-400" />
            <span className="font-mono">{availableUpdate.latest_version}</span>
          </button>
        )}

        {/* Upload File button */}
        {!isLocalActive && !remoteReadOnly && (
          <button
            onClick={handleUploadClick}
            className="p-1 rounded hover:bg-fill-hover text-fg-muted hover:text-fg transition-colors"
            title={t('header.uploadFiles')}
          >
            <Upload className="w-3.5 h-3.5 hover:text-indigo-500 dark:hover:text-indigo-400 transition-colors" />
          </button>
        )}

        {/* New Folder button */}
        {(isLocalActive || !remoteReadOnly) && (
          <button
            onClick={() => setNewFolderModalOpen(true)}
            className="p-1 rounded hover:bg-fill-hover text-fg-muted hover:text-fg transition-colors"
            title={isLocalActive ? t('header.newFolderLocal') : t('header.newFolderRemote')}
          >
            <FolderPlus className="w-3.5 h-3.5 hover:text-indigo-500 dark:hover:text-indigo-400 transition-colors" />
          </button>
        )}

        {/* Refresh button */}
        <button
          onClick={() => (isLocalActive ? refreshLocal() : refreshRemote())}
          disabled={isLocalActive ? isLoadingLocalFiles : isLoadingFiles}
          className="p-1 rounded hover:bg-fill-hover text-fg-muted hover:text-fg transition-colors disabled:opacity-50"
          title={isLocalActive ? t('header.refreshLocal') : t('header.refreshRemote')}
        >
          <RefreshCw
            className={`w-3.5 h-3.5 ${(isLocalActive ? isLoadingLocalFiles : isLoadingFiles) ? 'animate-spin' : ''}`}
          />
        </button>

        {/* External Terminal button (remote SFTP, Kubernetes pod or container) */}
        {!isLocalActive && (isSftp || canOpenK8sShell) && (
          <button
            type="button"
            onClick={() => openExternalTerminal(currentPath)}
            className="p-1 rounded hover:bg-fill-hover text-fg-muted hover:text-fg transition-colors"
            title={t('header.openTerminal', { path: currentPath })}
          >
            <Terminal className="w-3.5 h-3.5 hover:text-indigo-500 dark:hover:text-indigo-400 transition-colors" />
          </button>
        )}

        {/* Instant filter input */}
        <div className="relative flex items-center">
          <Search className="w-3.5 h-3.5 absolute left-2 text-fg-subtle pointer-events-none" />
          <input
            ref={searchInputRef}
            type="text"
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Escape') {
                setSearchQuery('');
                searchInputRef.current?.blur();
              }
            }}
            placeholder={t('header.filterPlaceholder')}
            className="w-36 focus:w-48 transition-all bg-surface-muted border border-border-subtle rounded-md pl-7 pr-12 py-1 text-xs text-fg placeholder-fg-subtle focus:outline-none focus:border-border-light focus:ring-1 focus:ring-border-light font-mono"
          />
          {searchQuery ? (
            <button
              type="button"
              onClick={() => {
                setSearchQuery('');
                searchInputRef.current?.focus();
              }}
              className="absolute right-1.5 p-0.5 rounded text-fg-muted hover:text-fg hover:bg-fill-hover transition-colors"
              title={t('header.clearFilter')}
            >
              <X className="w-3 h-3" />
            </button>
          ) : (
            <kbd className="absolute right-1.5 text-[9px] bg-fill-subtle border border-border-subtle text-fg-subtle px-1 py-0.5 rounded pointer-events-none">
              {MOD_KEY}F
            </kbd>
          )}
        </div>

        {/* Dual Pane toggle button */}
        <button
          onClick={toggleDualPane}
          className={`flex items-center gap-1.5 px-2.5 py-1 rounded-md text-xs border transition-all ${isDualPane
              ? 'bg-accent-brand/15 dark:bg-accent-brand/20 border-indigo-500/40 text-indigo-700 dark:text-indigo-300 shadow-sm'
              : 'bg-surface-muted hover:bg-surface-hover border-border-subtle text-fg-muted hover:text-fg-secondary'
            }`}
          title={t('header.dualPaneTitle', { shortcut: `${MOD_KEY}B` })}
        >
          <Columns2 className="w-3.5 h-3.5" />
          <span className="hidden sm:inline">{t('header.dualPane')}</span>
          <kbd className="text-[9px] text-fg-subtle bg-fill-subtle px-1 rounded">{MOD_KEY}B</kbd>
        </button>

        {/* Action history: always reachable, even with no transfer in the drawer */}
        <button
          onClick={toggleHistory}
          className={`p-1.5 rounded-md border transition-all ${
            isTransferDrawerOpen && transferDrawerTab === 'history'
              ? 'bg-accent-brand/15 dark:bg-accent-brand/20 border-indigo-500/40 text-indigo-700 dark:text-indigo-300'
              : 'bg-surface-muted hover:bg-surface-hover border-border-subtle text-fg-muted hover:text-fg-secondary'
          }`}
          title={t('header.openHistory')}
        >
          <History className="w-3.5 h-3.5" />
        </button>

        {/* Active transfers drawer trigger */}
        {activeTransfersCount > 0 && (
          <button
            onClick={toggleTransferDrawer}
            className="flex items-center gap-1.5 px-2.5 py-1 rounded-md text-xs bg-emerald-500/10 border border-emerald-500/30 text-emerald-700 dark:text-emerald-400 hover:bg-emerald-500/20 transition-all"
            title={t('header.openTransfers')}
          >
            <ArrowUpDown className="w-3.5 h-3.5" />
            <span className="font-mono text-[11px] font-semibold">{activeTransfersCount}</span>
          </button>
        )}
      </div>
    </header>
  );
};
