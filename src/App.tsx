import { useEffect } from 'react';
import { useOrbitFields, useOrbitStore } from './store/useOrbitStore';
import { isTauri, storageApi } from './services/storageApi';
import { topOverlay } from './lib/overlay';
import { Sidebar } from './components/layout/Sidebar';
import { Header } from './components/layout/Header';
import { WindowsTitlebar } from './components/layout/WindowsTitlebar';
import { DualPaneView } from './components/explorer/DualPaneView';
import { QuickLookModal } from './components/modals/QuickLookModal';
import { TransferDrawer } from './components/transfers/TransferDrawer';
import { NewConnectionModal } from './components/modals/NewConnectionModal';
import { ExportProfilesModal } from './components/modals/ExportProfilesModal';
import { SharedSourcesModal } from './components/modals/SharedSourcesModal';
import { SettingsModal } from './components/settings/SettingsModal';
import { ImportProfilesModal } from './components/modals/ImportProfilesModal';
import { HostKeyVerificationModal } from './components/modals/HostKeyVerificationModal';
import { UpdateModal } from './components/modals/UpdateModal';
import { TransferConflictModal } from './components/modals/TransferConflictModal';
import { ConfirmChangeModal } from './components/modals/ConfirmChangeModal';
import { LocalEditConflictModal } from './components/modals/LocalEditConflictModal';
import { HistoryConsentModal } from './components/modals/HistoryConsentModal';
import { ErrorBoundary } from './components/errors/ErrorBoundary';
import { AreaCrash, DialogBoundary } from './components/errors/CrashScreens';
import { HostKeyCrash } from './components/errors/HostKeyCrash';
import { pendingConflict } from './lib/localEdits';
import { listen } from '@tauri-apps/api/event';
import { getCurrentWindow } from '@tauri-apps/api/window';
import type { LocalEditInfo } from './types';
import { logger } from './lib/logger';

/** Dismisses the conflict whose dialog crashed; it stays reachable from the local edits menu. */
function dismissCurrentLocalEditConflict() {
  const { localEdits, dismissedLocalEditConflicts, dismissLocalEditConflict } = useOrbitStore.getState();
  const conflict = pendingConflict(localEdits, dismissedLocalEditConflicts);
  if (conflict) dismissLocalEditConflict(conflict.id);
}

const UPDATE_RECHECK_INTERVAL_MS = 60 * 60 * 1000;

export function App() {
  const {
    toggleDualPane,
    toggleQuickLook,
    quickLookFile,
    setQuickLookFile,
    loadPersistedProfiles,
    checkForUpdates,
    isNewConnectionModalOpen,
    isExportModalOpen,
    isSharedSourcesModalOpen,
    settingsSection,
    openSettings,
    isImportModalOpen,
    loadLocalEdits,
    applyLocalEditStatus,
    applyLocalEditClosed,
    confirmCloseLocalEdits,
    syncSystemTheme,
    syncSystemLanguage,
    loadHistorySettings,
    activeProfileId,
    currentPath,
    localPath,
    setNewConnectionModalOpen,
    setExportModalOpen,
    setSharedSourcesModalOpen,
    closeSettings,
    setImportModalOpen,
    setUpdateModalOpen,
    resolveTransferConflict,
  } = useOrbitFields(
    'toggleDualPane',
    'toggleQuickLook',
    'quickLookFile',
    'setQuickLookFile',
    'loadPersistedProfiles',
    'checkForUpdates',
    'isNewConnectionModalOpen',
    'isExportModalOpen',
    'isSharedSourcesModalOpen',
    'settingsSection',
    'openSettings',
    'isImportModalOpen',
    'loadLocalEdits',
    'applyLocalEditStatus',
    'applyLocalEditClosed',
    'confirmCloseLocalEdits',
    'syncSystemTheme',
    'syncSystemLanguage',
    'loadHistorySettings',
    'activeProfileId',
    'currentPath',
    'localPath',
    'setNewConnectionModalOpen',
    'setExportModalOpen',
    'setSharedSourcesModalOpen',
    'closeSettings',
    'setImportModalOpen',
    'setUpdateModalOpen',
    'resolveTransferConflict',
  );

  // Keep resolved theme & native window appearance synced with OS preference changes
  useEffect(() => {
    syncSystemTheme();
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    const media = window.matchMedia('(prefers-color-scheme: dark)');
    const onChange = () => syncSystemTheme();
    media.addEventListener('change', onChange);
    return () => media.removeEventListener('change', onChange);
  }, [syncSystemTheme]);

  // Follow OS language changes while the preference is 'system'
  useEffect(() => {
    // Catch an OS language change that happened before this listener was registered.
    syncSystemLanguage();
    if (typeof window === 'undefined') return;
    const onChange = () => syncSystemLanguage();
    window.addEventListener('languagechange', onChange);
    return () => window.removeEventListener('languagechange', onChange);
  }, [syncSystemLanguage]);

  // Local edit sessions: initial state, then backend events.
  useEffect(() => {
    if (!isTauri()) return;
    let disposed = false;
    const unlisteners: Array<() => void> = [];
    const track = (p: Promise<() => void>) =>
      p.then((un) => (disposed ? un() : unlisteners.push(un))).catch((err) =>
        logger.error('Failed to listen to local edit events:', err)
      );
    track(listen<LocalEditInfo>('local-edit://status', (e) => applyLocalEditStatus(e.payload)));
    track(listen<string>('local-edit://closed', (e) => applyLocalEditClosed(e.payload)));
    loadLocalEdits();
    return () => {
      disposed = true;
      unlisteners.forEach((un) => un());
    };
  }, [loadLocalEdits, applyLocalEditStatus, applyLocalEditClosed]);

  // Closing the window ends every local edit session: ask first.
  useEffect(() => {
    if (!isTauri()) return;
    let unlisten: (() => void) | undefined;
    let disposed = false;
    getCurrentWindow()
      .onCloseRequested(async (event) => {
        if (!(await confirmCloseLocalEdits())) event.preventDefault();
      })
      .then((un) => (disposed ? un() : (unlisten = un)))
      .catch((err) => logger.error('Failed to register close handler:', err));
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [confirmCloseLocalEdits]);

  // Load saved profiles from disk on startup & check for updates silently
  useEffect(() => {
    loadPersistedProfiles();
    loadHistorySettings();
    checkForUpdates(false);
  }, [loadPersistedProfiles, loadHistorySettings, checkForUpdates]);

  // Re-check hourly so long-running sessions see new releases and expired snoozes.
  // One unauthenticated GitHub API call per hour stays far below the rate limit.
  useEffect(() => {
    const timer = window.setInterval(() => checkForUpdates(false), UPDATE_RECHECK_INTERVAL_MS);
    return () => window.clearInterval(timer);
  }, [checkForUpdates]);

  // Singleton OS drag-and-drop listener (macOS Finder / Windows Explorer)
  useEffect(() => {
    if (!isTauri()) return;
    let unlisten: (() => void) | undefined;
    let isDisposed = false;
    let lastDropTime = 0;

    (async () => {
      try {
        const { getCurrentWebview } = await import('@tauri-apps/api/webview');
        const unlistenFn = await getCurrentWebview().onDragDropEvent(
          async (event) => {
            if (event.payload.type === 'drop') {
              const now = Date.now();
              if (now - lastDropTime < 400) {
                return; // debounce duplicate drop events
              }
              lastDropTime = now;

              const paths = event.payload.paths;
              if (!paths || paths.length === 0) return;

              const store = useOrbitStore.getState();
              // Pin the profile with the remote path: the loop below awaits folder scans, during
              // which the user may switch profiles.
              const { currentPath, activeProfileId: profileId, enqueueTransfers, enqueueFolder } = store;

              // Determine if drop happened over a specific folder element
              let targetDir = currentPath;
              const position = event.payload.position;
              if (position) {
                const scale = window.devicePixelRatio || 1;
                const elem = document.elementFromPoint(
                  position.x / scale,
                  position.y / scale
                );
                const folderElem = elem?.closest('[data-folder-path]');
                if (folderElem) {
                  const folderPath = folderElem.getAttribute('data-folder-path');
                  if (folderPath) {
                    targetDir = folderPath;
                  }
                }
              }

              const baseName = (path: string) => path.replace(/[/\\]+$/, '').split(/[/\\]/).pop() || 'file';
              // One question for the whole drop.
              const change = { action: 'upload' as const, count: paths.length, name: baseName(paths[0]), destination: targetDir };
              if (!(await store.confirmRemoteChange(profileId, change))) return;

              const files: { path: string; name: string }[] = [];
              for (const filePath of paths) {
                const name = baseName(filePath);
                let isDir = false;
                try {
                  isDir = await storageApi.localIsDir(filePath);
                } catch {
                  // Unreadable path: let the upload report the error.
                }
                if (isDir) {
                  await enqueueFolder({ direction: 'upload', sourcePath: filePath, destDir: targetDir, name, profileId, confirmed: true });
                } else {
                  files.push({ path: filePath, name });
                }
              }
              await enqueueTransfers(
                files.map(({ path, name }) => ({
                  direction: 'upload' as const,
                  localPath: path,
                  remotePath: targetDir === '/' ? `/${name}` : `${targetDir.replace(/\/+$/, '')}/${name}`,
                  fileName: name,
                })),
                { profileId, confirmed: true }
              );
            }
          }
        );

        if (isDisposed) {
          unlistenFn();
        } else {
          unlisten = unlistenFn;
        }
      } catch (err) {
        logger.error('Failed to register global Tauri drag-drop listener:', err);
      }
    })();

    return () => {
      isDisposed = true;
      if (unlisten) unlisten();
    };
  }, []);

  // Global keyboard shortcuts
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      // Cmd+, / Ctrl+,: settings, also from a text field but never over another dialog
      if ((e.metaKey || e.ctrlKey) && e.key === ',') {
        e.preventDefault();
        if (!topOverlay()) openSettings();
        return;
      }
      // The settings dialog handles its own keys (Space must press its buttons).
      if (settingsSection) return;

      // Don't intercept shortcuts if user is typing in an input
      const target = e.target as HTMLElement;
      if (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA') {
        return;
      }

      // Cmd+B / Ctrl+B: Toggle dual pane
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'b') {
        e.preventDefault();
        toggleDualPane();
        return;
      }

      // Space: Quick Look
      if (e.code === 'Space') {
        e.preventDefault();
        toggleQuickLook();
        return;
      }

      // Escape: close modal
      if (e.key === 'Escape') {
        if (quickLookFile) {
          e.preventDefault();
          setQuickLookFile(null);
        }
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [toggleDualPane, toggleQuickLook, quickLookFile, setQuickLookFile, settingsSection, openSettings]);

  return (
    <div className="flex flex-col h-screen w-screen overflow-hidden bg-background text-fg-secondary select-none antialiased">
      {/* Windows custom titlebar (hidden on macOS) */}
      <WindowsTitlebar />

      {/* Main app shell */}
      <div className="flex flex-1 h-full overflow-hidden">
        {/* Left Sidebar */}
        <ErrorBoundary
          area="sidebar"
          fallback={(crash) => (
            <AreaCrash crash={crash} className="w-60 flex-shrink-0 pt-10 border-r border-border-subtle" />
          )}
        >
          <Sidebar />
        </ErrorBoundary>

        {/* Right Main Panel */}
        <main className="flex-1 flex flex-col h-full overflow-hidden bg-background">
          <ErrorBoundary
            area="header"
            fallback={(crash) => (
              <AreaCrash crash={crash} className="max-h-48 flex-shrink-0 border-b border-border-subtle" />
            )}
          >
            <Header />
          </ErrorBoundary>
          <div className="flex-1 flex overflow-hidden relative">
            <ErrorBoundary
              area="explorer"
              // Another folder or connection may well render: do not stay stuck on the error.
              resetKey={JSON.stringify([activeProfileId, currentPath, localPath])}
              fallback={(crash) => <AreaCrash crash={crash} className="flex-1" />}
            >
              <DualPaneView />
            </ErrorBoundary>
          </div>
          <ErrorBoundary
            area="transfers"
            fallback={(crash) => (
              <AreaCrash crash={crash} className="max-h-48 flex-shrink-0 border-t border-border-subtle" />
            )}
          >
            <TransferDrawer />
          </ErrorBoundary>
        </main>
      </div>

      {/* Overlays & Modals: one boundary each, so a crash only closes its own dialog */}
      <DialogBoundary area="quick-look" onClose={() => setQuickLookFile(null)}>
        <QuickLookModal />
      </DialogBoundary>
      {isNewConnectionModalOpen && (
        <DialogBoundary area="connection-form" onClose={() => setNewConnectionModalOpen(false)}>
          <NewConnectionModal />
        </DialogBoundary>
      )}
      {isExportModalOpen && (
        <DialogBoundary area="export" onClose={() => setExportModalOpen(false)}>
          <ExportProfilesModal />
        </DialogBoundary>
      )}
      {isSharedSourcesModalOpen && (
        <DialogBoundary area="shared-sources" onClose={() => setSharedSourcesModalOpen(false)}>
          <SharedSourcesModal />
        </DialogBoundary>
      )}
      {settingsSection && (
        <DialogBoundary area="settings" onClose={closeSettings}>
          <SettingsModal section={settingsSection} />
        </DialogBoundary>
      )}
      {isImportModalOpen && (
        <DialogBoundary area="import" onClose={() => setImportModalOpen(false)}>
          <ImportProfilesModal />
        </DialogBoundary>
      )}
      <ErrorBoundary area="host-key" fallback={(crash) => <HostKeyCrash crash={crash} />}>
        <HostKeyVerificationModal />
      </ErrorBoundary>
      <DialogBoundary area="update" onClose={() => setUpdateModalOpen(false)}>
        <UpdateModal />
      </DialogBoundary>
      {/* Closing answers "cancel": the transfers waiting for a decision must not stay blocked. */}
      <DialogBoundary area="transfer-conflict" onClose={() => resolveTransferConflict(null)}>
        <TransferConflictModal />
      </DialogBoundary>
      <DialogBoundary area="local-edit-conflict" onClose={dismissCurrentLocalEditConflict}>
        <LocalEditConflictModal />
      </DialogBoundary>
      {/* Closing answers "cancel", like the dialog's own button. */}
      <DialogBoundary
        area="confirm-change"
        onClose={() => {
          const { changePrompts, resolveChangePrompt } = useOrbitStore.getState();
          if (changePrompts[0]) resolveChangePrompt(changePrompts[0].id, false);
        }}
      >
        <ConfirmChangeModal />
      </DialogBoundary>
      {/* Unanswered consent: nothing is recorded, and the question comes back at the next start. */}
      <DialogBoundary area="history-consent" onClose={() => useOrbitStore.setState({ historySettings: null })}>
        <HistoryConsentModal />
      </DialogBoundary>
    </div>
  );
}

export default App;
