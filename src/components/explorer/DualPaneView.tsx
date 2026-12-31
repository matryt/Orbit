import React, { useEffect, useRef } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { useOrbitFields, useOrbitStore } from '../../store/useOrbitStore';
import { ExplorerView } from './ExplorerView';
import { DragFloatingBadge } from './DragFloatingBadge';
import { useTranslation } from 'react-i18next';

export const DualPaneView: React.FC = () => {
  const { t } = useTranslation('explorer');
  const {
    isDualPane,
    currentPath,
    setCurrentPath,
    selectedRemotePath,
    selectRemoteFile,
    localPath,
    setLocalPath,
    selectedLocalPath,
    selectLocalFile,
    refreshLocal,
  } = useOrbitFields(
    'isDualPane',
    'currentPath',
    'setCurrentPath',
    'selectedRemotePath',
    'selectRemoteFile',
    'localPath',
    'setLocalPath',
    'selectedLocalPath',
    'selectLocalFile',
    'refreshLocal',
  );

  // Shallow comparison: a search returns a new array each time.
  const remoteFiles = useOrbitStore(useShallow((s) => s.getRemoteFiles()));
  const localFiles = useOrbitStore(useShallow((s) => s.getLocalFiles()));
  const hasAttemptedInitialLoad = useRef(false);

  useEffect(() => {
    if (isDualPane && !localPath && !hasAttemptedInitialLoad.current) {
      hasAttemptedInitialLoad.current = true;
      refreshLocal();
    }
  }, [isDualPane, localPath, refreshLocal]);

  if (!isDualPane) {
    return (
      <>
        <ExplorerView
          files={remoteFiles}
          currentPath={currentPath}
          onNavigate={setCurrentPath}
          selectedPath={selectedRemotePath}
          onSelect={selectRemoteFile}
        />
        <DragFloatingBadge />
      </>
    );
  }

  return (
    <div className="flex-1 flex h-full overflow-hidden divide-x divide-border-subtle relative">
      {/* Left Pane: Local Storage */}
      <div className="flex-1 flex flex-col h-full min-w-0">
        <ExplorerView
          title={t('panes.local')}
          files={localFiles}
          currentPath={localPath}
          onNavigate={setLocalPath}
          selectedPath={selectedLocalPath}
          onSelect={selectLocalFile}
          isLocal
        />
      </div>

      {/* Right Pane: Remote Storage */}
      <div className="flex-1 flex flex-col h-full min-w-0">
        <ExplorerView
          title={t('panes.remote')}
          files={remoteFiles}
          currentPath={currentPath}
          onNavigate={setCurrentPath}
          selectedPath={selectedRemotePath}
          onSelect={selectRemoteFile}
        />
      </div>
      <DragFloatingBadge />
    </div>
  );
};

