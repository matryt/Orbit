import React, { useRef, useState, useEffect, useMemo } from 'react';
import { useOrbitFields, useOrbitStore, TransferRequest } from '../../store/useOrbitStore';
import { FileIcon } from './FileIcon';
import { formatBytes, formatDate, formatDateTimeFull } from '../../lib/utils';
import { DirSize, FileEntry } from '../../types';
import {
  FolderUp,
  HardDrive,
  Server,
  Plus,
  FolderPlus,
  Pencil,
  Trash2,
  Eye,
  Download,
  Upload,
  ArrowRight,
  ArrowLeft,
  RefreshCw,
  AlertTriangle,
  Loader2,
  X,
  ArrowUp,
  ArrowDown,
  ArrowUpDown,
  ShieldAlert,
  Terminal,
  KeyRound,
  FilePen,
  Copy,
  CopyPlus,
  ClipboardPaste,
  FilePlus,
  Calculator,
  Link2,
  ScrollText,
  ArrowLeftRight,
} from 'lucide-react';
import { PermissionsModal } from '../modals/PermissionsModal';
import { ShareLinkModal } from '../modals/ShareLinkModal';
import { DialogBoundary } from '../errors/CrashScreens';
import { K8sPortForwardModal } from '../modals/K8sPortForwardModal';
import { open, save } from '@tauri-apps/plugin-dialog';
import { isTauri, storageApi } from '../../services/storageApi';
import { recordOperation } from '../../services/historyRecorder';
import {
  SortColumn,
  SortDirection,
  sortFiles,
  getDefaultDirection,
} from '../../lib/fileSort';
import { localDownloadTarget } from '../../lib/transferGroups';
import { isRcloneCryptProfile } from '../../lib/s3Utils';
import { ProfileLabelBadge, ProfileReminder } from '../profiles/ProfileLabel';
import { isK8sPodOrBelow, isK8sVirtualListing, isReadOnlyListing, k8sPodPath } from '../../lib/k8sPaths';
import { errorMessage } from '../../i18n/errors';
import { MOD_KEY } from '../../lib/platform';
import { Trans, useTranslation } from 'react-i18next';
import { logger } from '../../lib/logger';

interface ExplorerViewProps {
  files: FileEntry[];
  currentPath: string;
  onNavigate: (path: string) => void;
  selectedPath: string | null;
  onSelect: (path: string, multi?: boolean) => void;
  title?: string;
  isLocal?: boolean;
}

interface ContextMenuState {
  x: number;
  y: number;
  file: FileEntry | null;
}

/** Name, size, owner, date and permissions: shared by the header and every row. */
const COLUMNS =
  'grid grid-cols-[minmax(0,4.2fr)_minmax(0,1.6fr)_minmax(0,1.9fr)_minmax(0,2.2fr)_minmax(0,1.8fr)] gap-x-3';

export const ExplorerView: React.FC<ExplorerViewProps> = ({
  files,
  currentPath,
  onNavigate,
  selectedPath,
  onSelect,
  title,
  isLocal = false,
}) => {
  const { t } = useTranslation('explorer');
  const {
    setQuickLookFile,
    activePane,
    setActivePane,
    profiles,
    setNewConnectionModalOpen,
    createRemoteFolder,
    renameRemoteItem,
    deleteRemoteItem,
    refreshRemote,
    createLocalFolder,
    renameLocalItem,
    deleteLocalItem,
    refreshLocal,
    downloadFile,
    uploadFile,
    enqueueTransfers,
    enqueueFolder,
    isDualPane,
    isNewFolderModalOpen,
    setNewFolderModalOpen,
    searchQuery,
    remoteNavigationError,
    localNavigationError,
    clearNavigationError,
    elevateActiveSession,
    sudoCapability,
    selectedRemotePaths,
    selectedLocalPaths,
    activeDrag,
    setActiveDrag,
    openExternalTerminal,
    openK8sTerminal,
    activeProfileId,
    openLocalEdit,
    isElevated,
    createRemoteFile,
    createLocalFile,
    clipboard,
    copyToClipboard,
    pasteClipboard,
    duplicateItems,
  } = useOrbitFields(
    'setQuickLookFile',
    'activePane',
    'setActivePane',
    'profiles',
    'setNewConnectionModalOpen',
    'createRemoteFolder',
    'renameRemoteItem',
    'deleteRemoteItem',
    'refreshRemote',
    'createLocalFolder',
    'renameLocalItem',
    'deleteLocalItem',
    'refreshLocal',
    'downloadFile',
    'uploadFile',
    'enqueueTransfers',
    'enqueueFolder',
    'isDualPane',
    'isNewFolderModalOpen',
    'setNewFolderModalOpen',
    'searchQuery',
    'remoteNavigationError',
    'localNavigationError',
    'clearNavigationError',
    'elevateActiveSession',
    'sudoCapability',
    'selectedRemotePaths',
    'selectedLocalPaths',
    'activeDrag',
    'setActiveDrag',
    'openExternalTerminal',
    'openK8sTerminal',
    'activeProfileId',
    'openLocalEdit',
    'isElevated',
    'createRemoteFile',
    'createLocalFile',
    'clipboard',
    'copyToClipboard',
    'pasteClipboard',
    'duplicateItems',
  );
  const locale = useOrbitStore((s) => s.resolvedLanguage);

  const pane = isLocal ? 'local' : 'remote';
  const pasteAvailable = useOrbitStore((s) => s.canPaste(pane));

  const activeProfile = profiles.find((p) => p.id === activeProfileId);
  const isSftp = activeProfile?.type === 'sftp';
  const isS3 = activeProfile?.type === 's3';
  const isK8s = activeProfile?.type === 'k8s';
  // Bucket encrypted by rclone: files can be opened and downloaded, never changed nor shared.
  const isRcloneCrypt = isRcloneCryptProfile(activeProfile);
  // Root of an all-buckets S3 connection (its entries are buckets) or a Kubernetes level above
  // the containers' files (namespaces, pods, containers): Orbit neither creates, renames nor
  // deletes these entries, and nothing can be stored next to them.
  const isReadOnlyList = !isLocal && isReadOnlyListing(activeProfile, currentPath);
  // Kubernetes namespaces, pods or containers: not downloadable either.
  const isK8sVirtual = !isLocal && isK8sVirtualListing(activeProfile, currentPath);
  // kubectl shell / logs / port-forward work from a pod downwards.
  const canUseKubectl = (path: string) => !isLocal && isK8sPodOrBelow(activeProfile, path);
  const [portForwardPod, setPortForwardPod] = useState<string | null>(null);

  const selectedPaths = isLocal ? selectedLocalPaths : selectedRemotePaths;

  const isTargetOfDrag =
    Boolean(activeDrag?.isDragging) &&
    activeDrag?.hoverPane === (isLocal ? 'local' : 'remote') &&
    activeDrag?.source !== (isLocal ? 'local' : 'remote');

  const currentNavigationError = isLocal ? localNavigationError : remoteNavigationError;

  const containerRef = useRef<HTMLDivElement>(null);

  // Sorting State
  const [sortColumn, setSortColumn] = useState<SortColumn>('name');
  const [sortDirection, setSortDirection] = useState<SortDirection>('asc');

  const handleSort = (column: SortColumn) => {
    if (sortColumn === column) {
      setSortDirection((prev) => (prev === 'asc' ? 'desc' : 'asc'));
    } else {
      setSortColumn(column);
      setSortDirection(getDefaultDirection(column));
    }
  };

  const sortedFiles = useMemo(() => {
    return sortFiles(files, {
      column: sortColumn,
      direction: sortDirection,
      foldersFirst: true,
    });
  }, [files, sortColumn, sortDirection]);

  // Context Menu State
  const [contextMenu, setContextMenu] = useState<ContextMenuState | null>(null);

  // Action Modals State
  const [renameTarget, setRenameTarget] = useState<FileEntry | null>(null);
  const [renameInput, setRenameInput] = useState('');

  const [deleteTarget, setDeleteTarget] = useState<FileEntry | null>(null);
  const [deleteItemCount, setDeleteItemCount] = useState<number | null>(null);

  const [permissionsTarget, setPermissionsTarget] = useState<FileEntry | null>(null);
  const [shareTarget, setShareTarget] = useState<FileEntry | null>(null);

  useEffect(() => {
    if (!deleteTarget || !deleteTarget.is_dir) {
      setDeleteItemCount(null);
      return;
    }
    let active = true;
    const check = async () => {
      try {
        if (isLocal) {
          const res = await storageApi.listLocalDir(deleteTarget.path);
          if (active) setDeleteItemCount(res.entries.length);
        } else {
          const profileId = useOrbitStore.getState().activeProfileId;
          const entries = await storageApi.listDir(profileId, deleteTarget.path);
          if (active) setDeleteItemCount(entries.length);
        }
      } catch {
        if (active) setDeleteItemCount(null);
      }
    };
    check();
    return () => {
      active = false;
    };
  }, [deleteTarget, isLocal]);

  const [newFolderNameInput, setNewFolderNameInput] = useState('');
  const [isNewFileOpen, setNewFileOpen] = useState(false);
  const [newFileNameInput, setNewFileNameInput] = useState('');

  // Folder sizes computed on demand, keyed by path; cleared when navigating elsewhere.
  const [dirSizes, setDirSizes] = useState<Record<string, DirSize | 'loading' | 'error'>>({});
  // Bumped on every invalidation so results of requests started before it are dropped.
  const dirSizesGeneration = useRef(0);
  const clearDirSizes = () => {
    dirSizesGeneration.current += 1;
    setDirSizes({});
  };
  // Any change in the listing (refresh, copy, transfer, other profile) may change folder sizes.
  const listingSignature = useMemo(
    () => files.map((f) => `${f.path}|${f.size}|${f.modified_at}`).join('\n'),
    [files]
  );
  useEffect(() => {
    clearDirSizes();
  }, [currentPath, activeProfileId, listingSignature]);

  // Feedback for operations that run without a modal (copy, paste, duplicate).
  const [actionStatus, setActionStatus] = useState<{ kind: 'busy' | 'error'; message: string } | null>(null);
  const [modalError, setModalError] = useState<string | null>(null);
  const [isSubmitting, setIsSubmitting] = useState(false);

  // Close context menu on outside click or window blur
  useEffect(() => {
    const handleOutsideClick = () => setContextMenu(null);
    window.addEventListener('click', handleOutsideClick);
    window.addEventListener('blur', handleOutsideClick);
    return () => {
      window.removeEventListener('click', handleOutsideClick);
      window.removeEventListener('blur', handleOutsideClick);
    };
  }, []);

  // Sync rename input when target changes
  useEffect(() => {
    if (renameTarget) {
      setRenameInput(renameTarget.name);
      setModalError(null);
    }
  }, [renameTarget]);

  const isModalActive = isNewFolderModalOpen && activePane === (isLocal ? 'local' : 'remote');

  // Reset new folder input when modal opens
  useEffect(() => {
    if (isModalActive) {
      setNewFolderNameInput('');
      setModalError(null);
    }
  }, [isModalActive]);

  // Navigate up one folder
  const handleGoUp = () => {
    if (currentPath === '/' || currentPath === '' || currentPath === '\\') return;
    const isWindows = currentPath.includes('\\');
    const parts = currentPath.split(/[/\\]/).filter(Boolean);
    parts.pop();
    if (parts.length === 0) {
      onNavigate(isWindows ? currentPath.substring(0, 3) : '/');
    } else {
      const parent = isWindows
        ? parts.join('\\')
        : '/' + parts.join('/');
      onNavigate(parent);
    }
  };

  const isWindows = currentPath.includes('\\');
  const paneSegments = currentPath.split(/[/\\]/).filter(Boolean);
  const rootPrefix = isWindows ? currentPath.substring(0, 3) : '/';

  const handlePaneBreadcrumbClick = (index: number) => {
    if (index === -1) {
      onNavigate(rootPrefix);
    } else {
      const separator = isWindows ? '\\' : '/';
      const newPath = isWindows
        ? rootPrefix + paneSegments.slice(0, index + 1).join(separator)
        : '/' + paneSegments.slice(0, index + 1).join('/');
      onNavigate(newPath);
    }
  };

  const handleRowDoubleClick = (file: FileEntry) => {
    if (file.is_dir) {
      onNavigate(file.path);
    } else {
      setQuickLookFile(file);
    }
  };

  // Keyboard navigation & shortcuts inside list
  const handleKeyDown = (e: React.KeyboardEvent) => {
    // If a modal is open, let modal handle keys
    if (isNewFolderModalOpen || isNewFileOpen || renameTarget || deleteTarget || permissionsTarget || shareTarget || portForwardPod) return;

    const mod = e.metaKey || e.ctrlKey;
    if (mod && e.key.toLowerCase() === 'v' && pasteAvailable && !isReadOnlyList) {
      e.preventDefault();
      handlePaste();
      return;
    }

    if (sortedFiles.length === 0) return;

    const currentIndex = sortedFiles.findIndex((f) => f.path === selectedPath);
    const selectedFile = sortedFiles.find((f) => f.path === selectedPath);

    if (e.key === 'ArrowDown') {
      e.preventDefault();
      const nextIndex = currentIndex < sortedFiles.length - 1 ? currentIndex + 1 : 0;
      onSelect(sortedFiles[nextIndex].path);
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      const prevIndex = currentIndex > 0 ? currentIndex - 1 : sortedFiles.length - 1;
      onSelect(sortedFiles[prevIndex].path);
    } else if (e.key === 'Enter') {
      e.preventDefault();
      if (selectedFile) {
        handleRowDoubleClick(selectedFile);
      }
    } else if (mod && e.key.toLowerCase() === 'c' && selectedFile && !isReadOnlyList) {
      e.preventDefault();
      handleCopy(selectedFile);
    } else if (mod && e.key.toLowerCase() === 'd' && selectedFile && !isReadOnlyList) {
      e.preventDefault();
      handleDuplicate(selectedFile);
    } else if (e.key === 'F2' && selectedFile && !isReadOnlyList) {
      e.preventDefault();
      setRenameTarget(selectedFile);
    } else if ((e.key === 'Delete' || e.key === 'Backspace') && selectedFile && !isReadOnlyList) {
      e.preventDefault();
      setDeleteTarget(selectedFile);
    }
  };

  // Handle right click on table row
  const handleRowContextMenu = (e: React.MouseEvent, file: FileEntry) => {
    e.preventDefault();
    e.stopPropagation();
    setActivePane(isLocal ? 'local' : 'remote');

    // Keep a multi-selection when right-clicking one of its rows, so menu actions apply to it.
    if (!selectedPaths.includes(file.path)) {
      onSelect(file.path, false);
    }

    const menuWidth = 200;
    const menuHeight = isLocal ? 330 : 440;
    const x = Math.min(e.clientX, window.innerWidth - menuWidth - 12);
    const y = Math.min(e.clientY, window.innerHeight - menuHeight - 12);

    setContextMenu({ x, y, file });
  };

  // Handle right click on empty background
  const handleBackgroundContextMenu = (e: React.MouseEvent) => {
    e.preventDefault();
    setActivePane(isLocal ? 'local' : 'remote');
    // Nothing can be created or pasted next to the buckets themselves.
    if (isReadOnlyList) return;

    const menuWidth = 200;
    const menuHeight = isLocal ? 170 : 230;
    const x = Math.min(e.clientX, window.innerWidth - menuWidth - 12);
    const y = Math.min(e.clientY, window.innerHeight - menuHeight - 12);

    setContextMenu({ x, y, file: null });
  };

  // Trigger download with native Save dialog
  const handleDownload = async (file: FileEntry) => {
    setContextMenu(null);

    if (file.is_dir) {
      try {
        if (!isTauri()) return;
        const destDir = await open({ directory: true, multiple: false, title: t('dialogs.downloadFolderTitle', { name: file.name }) });
        if (typeof destDir === 'string') {
          await enqueueFolder({ direction: 'download', sourcePath: file.path, destDir, name: file.name });
        }
      } catch (err: any) {
        logger.error('Folder download prompt failed:', err);
      }
      return;
    }

    try {
      let targetPath: string | null = null;
      if (isTauri()) {
        targetPath = await save({ defaultPath: file.name, title: t('dialogs.downloadFileTitle', { name: file.name }) });
      } else {
        targetPath = `/Downloads/${file.name}`;
      }

      if (targetPath) {
        // The native save dialog already asked about overwriting an existing file.
        await enqueueTransfers(
          [{ direction: 'download', localPath: targetPath, remotePath: file.path, fileName: file.name }],
          { checkConflicts: false }
        );
      }
    } catch (err: any) {
      logger.error('Download prompt failed:', err);
    }
  };

  // Trigger file picker to upload files to remote currentPath
  const handleUploadDialog = async () => {
    setContextMenu(null);
    try {
      if (isTauri()) {
        const selected = await open({
          multiple: true,
          directory: false,
          title: t('dialogs.uploadTitle'),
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
    } catch (err: any) {
      logger.error('Upload prompt failed:', err);
    }
  };

  // Dual pane quick send from local to remote
  const handleSendToRemote = async (file: FileEntry) => {
    setContextMenu(null);
    const { currentPath: remoteCurrentPath, profiles: storeProfiles, activeProfileId: storeProfileId } = useOrbitStore.getState();
    const remoteProfile = storeProfiles.find((p) => p.id === storeProfileId);
    if (isReadOnlyListing(remoteProfile, remoteCurrentPath)) {
      setActionStatus({
        kind: 'error',
        message: isRcloneCryptProfile(remoteProfile)
          ? t('actions.cryptReadOnly')
          : remoteProfile?.type === 'k8s' ? t('actions.containerRequiredSend') : t('actions.bucketRequiredSend'),
      });
      return;
    }
    if (file.is_dir) {
      await enqueueFolder({ direction: 'upload', sourcePath: file.path, destDir: remoteCurrentPath, name: file.name });
      return;
    }
    const remoteTarget =
      remoteCurrentPath === '/'
        ? `/${file.name}`
        : `${remoteCurrentPath.replace(/\/+$/, '')}/${file.name}`;
    await uploadFile(file.path, remoteTarget, file.name);
  };

  // Dual pane quick download from remote to local
  const handleDownloadToLocal = async (file: FileEntry) => {
    setContextMenu(null);
    const { localPath: storeLocalPath } = useOrbitStore.getState();
    if (file.is_dir) {
      await enqueueFolder({ direction: 'download', sourcePath: file.path, destDir: storeLocalPath, name: file.name });
      return;
    }
    const target = localDownloadTarget(storeLocalPath, file.name);
    await downloadFile(file.path, target, file.name);
  };

  // Entries an action applies to: the whole selection when `file` belongs to it.
  const actionEntries = (file: FileEntry): FileEntry[] => {
    if (selectedPaths.length > 1 && selectedPaths.includes(file.path)) {
      const selected = files.filter((f) => selectedPaths.includes(f.path));
      if (selected.length > 0) return selected;
    }
    return [file];
  };

  const runAction = async (busyMessage: string, action: () => Promise<void>) => {
    setActionStatus({ kind: 'busy', message: busyMessage });
    try {
      await action();
      clearDirSizes();
      setActionStatus(null);
    } catch (err: any) {
      const msg = errorMessage(err);
      setActionStatus({ kind: 'error', message: msg });
    }
  };

  const handleCopy = (file: FileEntry) => {
    setContextMenu(null);
    copyToClipboard(pane, actionEntries(file));
  };

  const handleDuplicate = (file: FileEntry) => {
    setContextMenu(null);
    const entries = actionEntries(file);
    runAction(
      entries.length > 1
        ? t('actions.duplicateMany', { count: entries.length })
        : t('actions.duplicateOne', { name: file.name }),
      () => duplicateItems(pane, entries)
    );
  };

  const handlePaste = (destDir?: string) => {
    setContextMenu(null);
    const count = clipboard?.entries.length ?? 0;
    runAction(
      isLocal ? t('actions.pasteLocal', { count }) : t('actions.pasteRemote', { count }),
      () => pasteClipboard(pane, destDir)
    );
  };

  const handleComputeSize = async (file: FileEntry) => {
    setContextMenu(null);
    const path = file.path;
    const generation = dirSizesGeneration.current;
    setDirSizes((prev) => ({ ...prev, [path]: 'loading' }));
    try {
      const size = isLocal
        ? await storageApi.localDirSize(path)
        : await storageApi.dirSize(activeProfileId, path);
      if (generation !== dirSizesGeneration.current) return;
      setDirSizes((prev) => ({ ...prev, [path]: size }));
    } catch (err: any) {
      if (generation !== dirSizesGeneration.current) return;
      setDirSizes((prev) => ({ ...prev, [path]: 'error' }));
      const msg = errorMessage(err);
      setActionStatus({ kind: 'error', message: t('size.error', { name: file.name, error: msg }) });
    }
  };

  const openNewFileModal = () => {
    setActivePane(pane);
    setContextMenu(null);
    setNewFileNameInput('');
    setModalError(null);
    setNewFileOpen(true);
  };

  const handleCreateFileSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const name = newFileNameInput.trim();
    if (!name) return;
    setIsSubmitting(true);
    setModalError(null);
    try {
      if (isLocal) {
        await createLocalFile(name);
      } else {
        await createRemoteFile(name);
      }
      setNewFileOpen(false);
      setNewFileNameInput('');
    } catch (err: any) {
      const msg = errorMessage(err, t('modals.newFile.error'));
      setModalError(msg);
    } finally {
      setIsSubmitting(false);
    }
  };

  // Submit New Folder
  const handleCreateFolderSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const name = newFolderNameInput.trim();
    if (!name) return;

    setIsSubmitting(true);
    setModalError(null);
    try {
      if (isLocal) {
        await createLocalFolder(name);
      } else {
        await createRemoteFolder(name);
      }
      setNewFolderModalOpen(false);
      setNewFolderNameInput('');
    } catch (err: any) {
      const msg = errorMessage(err, t('modals.newFolder.error'));
      setModalError(msg);
    } finally {
      setIsSubmitting(false);
    }
  };

  // Submit Rename
  const handleRenameSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!renameTarget) return;
    const newName = renameInput.trim();
    if (!newName || newName === renameTarget.name) {
      setRenameTarget(null);
      return;
    }

    setIsSubmitting(true);
    setModalError(null);
    try {
      if (isLocal) {
        await renameLocalItem(renameTarget.path, newName);
      } else {
        await renameRemoteItem(renameTarget.path, newName);
      }
      setRenameTarget(null);
    } catch (err: any) {
      const msg = errorMessage(err, t('modals.rename.error'));
      setModalError(msg);
    } finally {
      setIsSubmitting(false);
    }
  };

  // Submit Delete
  const handleDeleteSubmit = async () => {
    if (!deleteTarget) return;

    setIsSubmitting(true);
    setModalError(null);
    try {
      if (isLocal) {
        await deleteLocalItem(deleteTarget.path);
      } else {
        await deleteRemoteItem(deleteTarget.path, deleteTarget.is_dir);
      }
      setDeleteTarget(null);
    } catch (err: any) {
      const msg = errorMessage(err, t('modals.delete.error'));
      setModalError(msg);
    } finally {
      setIsSubmitting(false);
    }
  };

  // Submit Permissions Change
  const handleSavePermissions = async (
    mode: number,
    owner: string | null,
    group: string | null,
    recursive: boolean
  ) => {
    if (!permissionsTarget) return;
    if (isLocal) {
      await storageApi.setLocalPermissions(
        permissionsTarget.path,
        mode,
        owner,
        group,
        recursive
      );
      await refreshLocal();
    } else {
      const record = (error?: unknown) =>
        recordOperation({
          kind: 'chmod',
          profile: activeProfile ? { id: activeProfile.id, name: activeProfile.name, type: activeProfile.type } : null,
          source: permissionsTarget.path,
          isFolder: permissionsTarget.is_dir,
          error,
        });
      try {
        await storageApi.setPermissions(
          activeProfileId,
          permissionsTarget.path,
          mode,
          owner,
          group,
          recursive
        );
      } catch (err) {
        record(err);
        throw err;
      }
      record();
      await refreshRemote();
    }
  };

  // Emphasis used by the irreversible-deletion warnings.
  const dangerText = <span className="text-red-600 dark:text-red-400 font-medium" />;

  // Pointer-based Drag & Drop (supports multi-selection, Escape cancellation, and works without WebKit Cocoa conflicts)
  const handleRowPointerDown = (e: React.PointerEvent, file: FileEntry) => {
    // Only proceed on main left-click, and don't initiate drag if modifier keys are pressed (let click handle multi-select toggle)
    if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey) return;

    const startX = e.clientX;
    const startY = e.clientY;
    let isDragActive = false;

    // Determine files to drag
    let dragFiles: FileEntry[];
    if (selectedPaths.includes(file.path)) {
      dragFiles = files.filter((f) => selectedPaths.includes(f.path));
      if (dragFiles.length === 0) dragFiles = [file];
    } else {
      onSelect(file.path, false);
      dragFiles = [file];
    }
    // Namespaces, pods and containers cannot be dragged (a download would copy a whole cluster
    // or file system).
    if (isK8sVirtual) return;

    const cleanup = () => {
      window.removeEventListener('pointermove', handlePointerMove);
      window.removeEventListener('pointerup', handlePointerUp);
      window.removeEventListener('pointercancel', handlePointerCancel);
      window.removeEventListener('keydown', handleKeyDown);
      setActiveDrag(null);
    };

    const handleKeyDown = (keyEvent: KeyboardEvent) => {
      if (keyEvent.key === 'Escape') {
        keyEvent.preventDefault();
        keyEvent.stopPropagation();
        cleanup();
      }
    };

    const handlePointerCancel = () => {
      cleanup();
    };

    const handlePointerMove = (moveEvent: PointerEvent) => {
      const dist = Math.hypot(moveEvent.clientX - startX, moveEvent.clientY - startY);
      if (!isDragActive && dist < 6) {
        return;
      }

      if (!isDragActive) {
        isDragActive = true;
      }

      moveEvent.preventDefault();

      // Detect pane & folder under cursor
      const elem = document.elementFromPoint(moveEvent.clientX, moveEvent.clientY);
      const paneElem = elem?.closest('[data-pane]');
      const targetPane = paneElem?.getAttribute('data-pane') as 'local' | 'remote' | null;

      const folderElem = elem?.closest('[data-folder-path]');
      const targetFolder = folderElem?.getAttribute('data-folder-path') || null;

      setActiveDrag({
        source: isLocal ? 'local' : 'remote',
        files: dragFiles,
        currentX: moveEvent.clientX,
        currentY: moveEvent.clientY,
        isDragging: true,
        hoverPane: targetPane,
        hoverFolderPath: targetFolder,
      });
    };

    const handlePointerUp = async (upEvent: PointerEvent) => {
      window.removeEventListener('pointermove', handlePointerMove);
      window.removeEventListener('pointerup', handlePointerUp);
      window.removeEventListener('pointercancel', handlePointerCancel);
      window.removeEventListener('keydown', handleKeyDown);

      if (!isDragActive) {
        setActiveDrag(null);
        return;
      }

      const elem = document.elementFromPoint(upEvent.clientX, upEvent.clientY);
      const paneElem = elem?.closest('[data-pane]');
      const targetPane = paneElem?.getAttribute('data-pane') as 'local' | 'remote' | null;
      const folderElem = elem?.closest('[data-folder-path]');
      const targetFolder = folderElem?.getAttribute('data-folder-path') || null;

      setActiveDrag(null);

      // Only execute transfer if released on the opposite pane
      if (targetPane && targetPane !== (isLocal ? 'local' : 'remote')) {
        const store = useOrbitStore.getState();
        // Pin the profile for the whole drop: the loop awaits folder scans, during which the
        // user may switch profiles.
        const profileId = store.activeProfileId;
        const remoteProfile = store.profiles.find((p) => p.id === profileId);
        // Check the store's remote state: during a local -> remote drag, this component's `isReadOnlyList` is false.
        if (targetPane === 'remote' && isReadOnlyListing(remoteProfile, targetFolder || store.currentPath)) {
          setActionStatus({
            kind: 'error',
            message: isRcloneCryptProfile(remoteProfile)
              ? t('actions.cryptReadOnly')
              : remoteProfile?.type === 'k8s' ? t('actions.containerRequiredDrop') : t('actions.bucketRequiredDrop'),
          });
          return;
        }
        const targetBaseDir =
          targetFolder ||
          (targetPane === 'remote' ? store.currentPath : store.localPath);

        if (targetPane === 'remote') {
          // One question for the whole drop.
          const change = {
            action: 'upload' as const,
            count: dragFiles.length,
            name: dragFiles[0].name,
            destination: targetBaseDir,
          };
          if (!(await store.confirmRemoteChange(profileId, change))) return;
        }

        const requests: TransferRequest[] = [];
        for (const item of dragFiles) {
          if (item.is_dir) {
            await store.enqueueFolder({
              direction: isLocal ? 'upload' : 'download',
              sourcePath: item.path,
              destDir: targetBaseDir,
              name: item.name,
              profileId,
              confirmed: true,
            });
          } else if (isLocal && targetPane === 'remote') {
            const remoteTarget =
              targetBaseDir === '/'
                ? `/${item.name}`
                : `${targetBaseDir.replace(/\/+$/, '')}/${item.name}`;
            requests.push({ direction: 'upload', localPath: item.path, remotePath: remoteTarget, fileName: item.name });
          } else if (!isLocal && targetPane === 'local') {
            const localTarget = localDownloadTarget(targetBaseDir, item.name);
            requests.push({ direction: 'download', localPath: localTarget, remotePath: item.path, fileName: item.name });
          }
        }
        await store.enqueueTransfers(requests, { profileId, confirmed: true });
      }
    };

    window.addEventListener('pointermove', handlePointerMove);
    window.addEventListener('pointerup', handlePointerUp);
    window.addEventListener('pointercancel', handlePointerCancel);
    window.addEventListener('keydown', handleKeyDown);
  };

  return (
    <div
      ref={containerRef}
      data-pane={isLocal ? 'local' : 'remote'}
      data-current-path={currentPath}
      tabIndex={0}
      onFocus={() => setActivePane(isLocal ? 'local' : 'remote')}
      onClick={() => setActivePane(isLocal ? 'local' : 'remote')}
      onKeyDown={handleKeyDown}
      onContextMenu={handleBackgroundContextMenu}
      className="flex-1 flex flex-col h-full bg-background overflow-hidden outline-none select-none relative"
    >
      {/* Pane title bar if specified (e.g. for dual pane) */}
      {title && (
        <div className="h-8 px-3 flex items-center justify-between bg-surface-muted/60 border-b border-border-subtle text-xs text-fg-muted font-mono">
          <div className="flex items-center gap-1.5 min-w-0 flex-1">
            <button
              type="button"
              onClick={handleGoUp}
              disabled={currentPath === '/' || currentPath === '' || currentPath === '\\'}
              className="p-1 rounded hover:bg-fill-hover text-fg-muted hover:text-fg disabled:opacity-30 disabled:hover:bg-transparent transition-colors flex-shrink-0"
              title={t('toolbar.goUp')}
            >
              <FolderUp className="w-3.5 h-3.5" />
            </button>
            <div className="flex items-center gap-1 font-semibold text-fg-secondary flex-shrink-0">
              <HardDrive className="w-3.5 h-3.5 text-fg-muted" />
              <span>{title}</span>
            </div>
            {!isLocal && <ProfileLabelBadge profile={activeProfile} />}
            <span className="text-fg-subtle flex-shrink-0">/</span>
            <div className="flex items-center gap-1 overflow-x-auto no-scrollbar text-[11px] min-w-0">
              <button
                type="button"
                onClick={() => handlePaneBreadcrumbClick(-1)}
                className="hover:text-fg text-fg-muted transition-colors flex-shrink-0"
                title={t('toolbar.root')}
              >
                {rootPrefix}
              </button>
              {paneSegments.map((segment, idx) => (
                <React.Fragment key={idx}>
                  <span className="text-fg-subtle flex-shrink-0">/</span>
                  <button
                    type="button"
                    onClick={() => handlePaneBreadcrumbClick(idx)}
                    className={`hover:text-fg transition-colors truncate max-w-[100px] flex-shrink-0 ${idx === paneSegments.length - 1 ? 'text-fg font-semibold' : 'text-fg-muted'
                      }`}
                    title={segment}
                  >
                    {segment}
                  </button>
                </React.Fragment>
              ))}
            </div>
          </div>
          <div className="flex items-center gap-1 flex-shrink-0 ml-2">
            <span className="text-[11px] text-fg-subtle">
              {t('status.items', { count: files.length })}
              {searchQuery.trim() ? ` ${t('status.filtered')}` : ''}
            </span>
            {!isLocal && (isSftp || canUseKubectl(currentPath)) && (
              <button
                type="button"
                onKeyDown={(e) => e.stopPropagation()}
                onClick={() => openExternalTerminal(currentPath)}
                className="p-1 rounded hover:bg-fill-hover text-fg-muted hover:text-fg transition-colors ml-1"
                title={t('toolbar.openTerminal', { path: currentPath })}
              >
                <Terminal className="w-3.5 h-3.5 hover:text-indigo-500 dark:hover:text-indigo-400 transition-colors" />
              </button>
            )}
          </div>
        </div>
      )}

      {/* Table Header with interactive column sorting */}
      <div
        onKeyDown={(e) => e.stopPropagation()}
        className={`${COLUMNS} px-4 py-2 text-[11px] font-medium text-fg-subtle uppercase tracking-wider border-b border-border-subtle bg-surface/30 select-none`}
      >
        <button
          type="button"
          onClick={() => handleSort('name')}
          className="flex items-center gap-1.5 hover:text-fg transition-colors text-left group"
          title={t('sortBy.name')}
        >
          <span className={sortColumn === 'name' ? 'text-fg font-semibold' : ''}>{t('columns.name')}</span>
          {sortColumn === 'name' ? (
            sortDirection === 'asc' ? (
              <ArrowUp className="w-3 h-3 text-sky-500 dark:text-sky-400 flex-shrink-0" />
            ) : (
              <ArrowDown className="w-3 h-3 text-sky-500 dark:text-sky-400 flex-shrink-0" />
            )
          ) : (
            <ArrowUpDown className="w-3 h-3 text-fg-subtle opacity-0 group-hover:opacity-100 transition-opacity flex-shrink-0" />
          )}
        </button>

        <button
          type="button"
          onClick={() => handleSort('size')}
          className="flex items-center justify-end gap-1.5 hover:text-fg transition-colors group text-right"
          title={t('sortBy.size')}
        >
          {sortColumn === 'size' ? (
            sortDirection === 'asc' ? (
              <ArrowUp className="w-3 h-3 text-sky-500 dark:text-sky-400 flex-shrink-0" />
            ) : (
              <ArrowDown className="w-3 h-3 text-sky-500 dark:text-sky-400 flex-shrink-0" />
            )
          ) : (
            <ArrowUpDown className="w-3 h-3 text-fg-subtle opacity-0 group-hover:opacity-100 transition-opacity flex-shrink-0" />
          )}
          <span className={sortColumn === 'size' ? 'text-fg font-semibold' : ''}>{t('columns.size')}</span>
        </button>

        <button
          type="button"
          onClick={() => handleSort('owner')}
          className="flex items-center justify-end gap-1.5 hover:text-fg transition-colors group text-right"
          title={t('sortBy.owner')}
        >
          {sortColumn === 'owner' ? (
            sortDirection === 'asc' ? (
              <ArrowUp className="w-3 h-3 text-sky-500 dark:text-sky-400 flex-shrink-0" />
            ) : (
              <ArrowDown className="w-3 h-3 text-sky-500 dark:text-sky-400 flex-shrink-0" />
            )
          ) : (
            <ArrowUpDown className="w-3 h-3 text-fg-subtle opacity-0 group-hover:opacity-100 transition-opacity flex-shrink-0" />
          )}
          <span className={sortColumn === 'owner' ? 'text-fg font-semibold' : ''}>{t('columns.owner')}</span>
        </button>

        <button
          type="button"
          onClick={() => handleSort('mtime')}
          className="flex items-center justify-end gap-1.5 hover:text-fg transition-colors group text-right"
          title={t('sortBy.mtime')}
        >
          {sortColumn === 'mtime' ? (
            sortDirection === 'asc' ? (
              <ArrowUp className="w-3 h-3 text-sky-500 dark:text-sky-400 flex-shrink-0" />
            ) : (
              <ArrowDown className="w-3 h-3 text-sky-500 dark:text-sky-400 flex-shrink-0" />
            )
          ) : (
            <ArrowUpDown className="w-3 h-3 text-fg-subtle opacity-0 group-hover:opacity-100 transition-opacity flex-shrink-0" />
          )}
          <span className={sortColumn === 'mtime' ? 'text-fg font-semibold' : ''}>{t('columns.mtime')}</span>
        </button>

        <button
          type="button"
          onClick={() => handleSort('permissions')}
          className="flex items-center justify-end gap-1 hover:text-fg transition-colors group text-right font-mono"
          title={t('sortBy.permissions')}
        >
          {sortColumn === 'permissions' ? (
            sortDirection === 'asc' ? (
              <ArrowUp className="w-3 h-3 text-sky-500 dark:text-sky-400 flex-shrink-0" />
            ) : (
              <ArrowDown className="w-3 h-3 text-sky-500 dark:text-sky-400 flex-shrink-0" />
            )
          ) : (
            <ArrowUpDown className="w-3 h-3 text-fg-subtle opacity-0 group-hover:opacity-100 transition-opacity flex-shrink-0" />
          )}
          <span className={sortColumn === 'permissions' ? 'text-fg font-semibold' : ''}>{t('columns.permissions')}</span>
        </button>
      </div>

      {/* Persistent status region for screen readers */}
      <div role="status" aria-live="polite" className="sr-only">
        {currentNavigationError ? currentNavigationError.message : ''}
      </div>

      {/* Navigation / Permission Error Banner */}
      {currentNavigationError && (
        <div
          role="status"
          onKeyDown={(e) => e.stopPropagation()}
          className="mx-2 my-1.5 p-2.5 rounded-lg bg-red-500/10 border border-red-500/25 flex items-start justify-between gap-2.5 text-xs animate-in fade-in duration-150"
        >
          <div className="flex items-start gap-2 min-w-0">
            <AlertTriangle className="w-4 h-4 text-red-500 dark:text-red-400 flex-shrink-0 mt-0.5" />
            <div className="space-y-1.5 min-w-0">
              <div className="text-red-700 dark:text-red-300 font-medium">
                {currentNavigationError.message}
              </div>
              {currentNavigationError.isPermissionDenied && !isLocal && sudoCapability === 'passwordless' && (
                <div className="pt-0.5">
                  <button
                    type="button"
                    onClick={() => elevateActiveSession(currentNavigationError.path)}
                    className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded bg-amber-500/20 hover:bg-amber-500/30 border border-amber-500/40 text-amber-800 dark:text-amber-200 text-[11px] font-medium transition-all shadow-sm"
                  >
                    <ShieldAlert className="w-3.5 h-3.5 text-amber-600 dark:text-amber-400" />
                    <span>{t('navigation.openWithSudo')}</span>
                  </button>
                </div>
              )}
            </div>
          </div>
          <button
            type="button"
            onClick={() => clearNavigationError(isLocal ? 'local' : 'remote')}
            className="p-1 rounded text-fg-muted hover:text-fg hover:bg-fill-hover transition-colors flex-shrink-0"
            title={t('navigation.dismiss')}
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}

      {/* Copy / paste / size feedback */}
      {actionStatus && (
        <div
          role="status"
          onKeyDown={(e) => e.stopPropagation()}
          className={`mx-2 my-1.5 p-2.5 rounded-lg flex items-start justify-between gap-2.5 text-xs border ${actionStatus.kind === 'error' ? 'bg-red-500/10 border-red-500/25 text-red-700 dark:text-red-300' : 'bg-sky-500/10 border-sky-500/25 text-sky-700 dark:text-sky-200'}`}
        >
          <div className="flex items-start gap-2 min-w-0">
            {actionStatus.kind === 'busy' ? (
              <Loader2 className="w-4 h-4 animate-spin flex-shrink-0 mt-0.5" />
            ) : (
              <AlertTriangle className="w-4 h-4 text-red-500 dark:text-red-400 flex-shrink-0 mt-0.5" />
            )}
            <span className="break-words min-w-0">{actionStatus.message}</span>
          </div>
          {actionStatus.kind === 'error' && (
            <button
              type="button"
              onClick={() => setActionStatus(null)}
              className="p-1 rounded text-fg-muted hover:text-fg hover:bg-fill-hover transition-colors flex-shrink-0"
              title={t('navigation.dismiss')}
            >
              <X className="w-3.5 h-3.5" />
            </button>
          )}
        </div>
      )}

      {/* Files List */}
      <div className="relative flex-1 overflow-y-auto px-1 py-1 divide-y divide-transparent">
        {isTargetOfDrag && (
          <div className="absolute inset-1 z-20 pointer-events-none border-2 border-dashed border-indigo-500 bg-indigo-500/15 backdrop-blur-[1px] flex items-center justify-center rounded-lg animate-in fade-in duration-100">
            <div className="flex items-center gap-2 px-3.5 py-2 rounded-lg bg-surface-elevated/95 border border-indigo-500/40 text-fg text-xs font-medium shadow-2xl">
              <Upload className="w-4 h-4 text-indigo-500 dark:text-indigo-400 animate-bounce" />
              <span>
                {isLocal
                  ? t('list.dropDownload', { count: activeDrag?.files.length ?? 0 })
                  : t('list.dropUpload', { count: activeDrag?.files.length ?? 0 })}
              </span>
            </div>
          </div>
        )}
        {/* Parent directory shortcut if not root */}
        {currentPath !== '/' && currentPath !== '' && (
          <div
            onDoubleClick={handleGoUp}
            className={`${COLUMNS} px-3 py-1.5 rounded text-xs text-fg-muted hover:bg-surface-hover hover:text-fg cursor-pointer items-center transition-colors`}
          >
            <div className="flex items-center gap-2.5">
              <FolderUp className="w-4 h-4 text-fg-subtle" />
              <span className="font-mono text-fg-muted">..</span>
            </div>
            <div className="flex justify-end whitespace-nowrap text-fg-subtle font-mono text-[11px]">{t('list.parentFolder')}</div>
            <div className="text-right text-fg-subtle font-mono text-[11px]">--</div>
            <div className="text-right text-fg-subtle text-[11px]">--</div>
            <div className="text-right text-fg-subtle font-mono text-[10px]">--</div>
          </div>
        )}

        {sortedFiles.length === 0 ? (
          <div className="h-64 flex flex-col items-center justify-center text-center p-6 text-fg-subtle">
            {!isLocal && profiles.length === 0 ? (
              <>
                <div className="w-10 h-10 rounded-full bg-fill-subtle border border-border-subtle flex items-center justify-center mb-2.5">
                  <Server className="w-5 h-5 text-fg-subtle" />
                </div>
                <p className="text-fg-secondary text-xs font-medium">{t('empty.noServerTitle')}</p>
                <p className="text-fg-subtle text-[11px] mt-1 mb-3">
                  {t('empty.noServerHint')}
                </p>
                <button
                  type="button"
                  onClick={() => setNewConnectionModalOpen(true)}
                  className="px-3 py-1.5 rounded-md bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-medium transition-all flex items-center gap-1.5"
                >
                  <Plus className="w-3.5 h-3.5" />
                  <span>{t('empty.newConnection')}</span>
                </button>
              </>
            ) : (
              <div className="flex flex-col items-center gap-2">
                <p className="text-xs">
                  {searchQuery.trim()
                    ? t('empty.noMatch', { query: searchQuery })
                    : isK8sVirtual
                      ? t('empty.noK8sEntries')
                      : isReadOnlyList && !isRcloneCrypt
                      ? t('empty.noBuckets')
                      : t('empty.emptyFolder')}
                </p>
                {!searchQuery.trim() && (
                  <div className="flex items-center gap-2">
                    {!isReadOnlyList && (
                    <button
                      type="button"
                      onClick={() => {
                        setActivePane(isLocal ? 'local' : 'remote');
                        setNewFolderModalOpen(true);
                      }}
                      className="px-2.5 py-1 rounded bg-fill-subtle hover:bg-fill-hover text-fg-secondary text-xs flex items-center gap-1.5 transition-colors"
                    >
                      <FolderPlus className="w-3.5 h-3.5 text-indigo-500 dark:text-indigo-400" />
                      <span>{t('empty.createFolder')}</span>
                    </button>
                    )}
                    {!isLocal && !isReadOnlyList && (
                      <button
                        type="button"
                        onClick={handleUploadDialog}
                        className="px-2.5 py-1 rounded bg-indigo-600/15 dark:bg-indigo-600/20 hover:bg-indigo-600/25 dark:hover:bg-indigo-600/30 text-indigo-700 dark:text-indigo-300 border border-indigo-500/30 text-xs flex items-center gap-1.5 transition-colors"
                      >
                        <Upload className="w-3.5 h-3.5 text-indigo-500 dark:text-indigo-400" />
                        <span>{t('menu.uploadFiles')}</span>
                      </button>
                    )}
                  </div>
                )}
              </div>
            )}
          </div>
        ) : (
          sortedFiles.map((file) => {
            const isSelected = selectedPaths.includes(file.path) || file.path === selectedPath;
            const isHoveredTarget = Boolean(
              activeDrag?.isDragging &&
              activeDrag?.hoverFolderPath === file.path &&
              activeDrag?.source !== (isLocal ? 'local' : 'remote')
            );

            return (
              <div
                key={file.path}
                data-folder-path={file.is_dir ? file.path : undefined}
                onPointerDown={(e) => handleRowPointerDown(e, file)}
                onClick={(e) => onSelect(file.path, e.metaKey || e.ctrlKey)}
                onDoubleClick={() => handleRowDoubleClick(file)}
                onContextMenu={(e) => handleRowContextMenu(e, file)}
                className={`${COLUMNS} px-3 py-1.5 rounded text-xs items-center cursor-pointer transition-colors select-none ${isHoveredTarget
                    ? 'ring-2 ring-indigo-500 bg-indigo-500/20 dark:bg-indigo-500/25 text-fg font-medium'
                    : isSelected
                      ? 'bg-indigo-600/15 dark:bg-indigo-600/20 text-fg border border-indigo-500/35 dark:border-indigo-500/30 font-medium'
                      : 'text-fg-secondary hover:bg-surface-hover hover:text-fg'
                  }`}
              >
                {/* Name */}
                <div className="flex items-center gap-2.5 min-w-0 pr-2">
                  <FileIcon name={file.name} isDir={file.is_dir} />
                  <span className="truncate">{file.name}</span>
                </div>

                {/* Size */}
                {(() => {
                  const dirSize = file.is_dir ? dirSizes[file.path] : undefined;
                  let label = file.is_dir ? '--' : formatBytes(file.size);
                  let tooltip: string | undefined;
                  if (dirSize === 'loading') label = '…';
                  else if (dirSize === 'error') label = '?';
                  else if (dirSize) {
                    const partial = dirSize.skipped_entries > 0;
                    label = `${partial ? '≥ ' : ''}${dirSize.total_bytes === 0 ? '0 B' : formatBytes(dirSize.total_bytes)}`;
                    const num = (n: number) => n.toLocaleString(locale);
                    tooltip = [
                      t('size.bytes', { count: dirSize.total_bytes, n: num(dirSize.total_bytes) }),
                      t('size.files', { count: dirSize.file_count, n: num(dirSize.file_count) }),
                      t('size.dirs', { count: dirSize.dir_count, n: num(dirSize.dir_count) }),
                      ...(partial
                        ? [t('size.skipped', { count: dirSize.skipped_entries, n: num(dirSize.skipped_entries) })]
                        : []),
                    ].join(' · ');
                  }
                  return (
                    <div
                      className={`text-right font-mono text-[11px] whitespace-nowrap ${dirSize && dirSize !== 'error' ? 'text-sky-600 dark:text-sky-300' : 'text-fg-muted'}`}
                      title={tooltip}
                    >
                      {dirSize === 'loading' ? (
                        <Loader2 className="w-3 h-3 animate-spin inline-block text-fg-subtle" />
                      ) : (
                        label
                      )}
                    </div>
                  );
                })()}

                {/* Owner / Group */}
                <div
                  className="text-right font-mono text-[11px] text-fg-muted truncate"
                  title={file.owner ? `${file.owner}${file.group ? `:${file.group}` : ''}` : undefined}
                >
                  {file.owner ? `${file.owner}${file.group ? `:${file.group}` : ''}` : '--'}
                </div>

                {/* Modified date */}
                <div
                  className="text-right text-[11px] text-fg-muted truncate"
                  title={formatDateTimeFull(file.modified_at, locale)}
                >
                  {formatDate(file.modified_at, undefined, locale)}
                </div>

                {/* Permissions / Attr */}
                <div
                  className="text-right font-mono text-[10px] text-fg-subtle truncate"
                  title={file.permissions || (file.is_dir ? 'drwxr-xr-x' : '-rw-r--r--')}
                >
                  {file.permissions || (file.is_dir ? 'drwxr-xr-x' : '-rw-r--r--')}
                </div>
              </div>
            );
          })
        )}
      </div>

      {/* Bottom status bar for the pane */}
      <div className="h-6 px-3 bg-surface-muted/40 border-t border-border-subtle flex items-center justify-between gap-4 text-[11px] text-fg-subtle font-mono whitespace-nowrap overflow-hidden">
        <div className="flex items-center gap-2 flex-shrink-0">
          <span>
            {t('status.items', { count: files.length })}
            {searchQuery.trim() ? ` ${t('status.filtered')}` : ''}
          </span>
          <span className="text-fg-subtle">·</span>
          <span className="text-fg-muted">
            {t('status.sort', {
              column: t(`columns.${sortColumn}`),
              direction: sortDirection === 'asc' ? t('status.asc') : t('status.desc'),
            })}
          </span>
        </div>
        <div className="min-w-0 truncate">
          {t('status.hintMenu')}
          <span className="mx-3">•</span>
          {t('status.hintPreview')}
        </div>
      </div>

      {/* Context Menu Dropdown */}
      {contextMenu && (
        <div
          style={{ top: `${contextMenu.y}px`, left: `${contextMenu.x}px` }}
          onClick={(e) => e.stopPropagation()}
          className="fixed z-50 w-52 bg-surface-elevated/95 backdrop-blur-xl border border-border-light rounded-lg shadow-2xl py-1 text-xs text-fg-secondary select-none animate-in fade-in duration-75"
        >
          {contextMenu.file ? (
            <>
              {/* Quick Look */}
              {!contextMenu.file.is_dir && (
                <button
                  type="button"
                  onClick={() => {
                    const f = contextMenu.file;
                    setContextMenu(null);
                    if (f) setQuickLookFile(f);
                  }}
                  className="w-full flex items-center justify-between px-3 py-1.5 hover:bg-fill-hover hover:text-fg transition-colors"
                >
                  <div className="flex items-center gap-2">
                    <Eye className="w-3.5 h-3.5 text-fg-muted" />
                    <span>{t('menu.quickLook')}</span>
                  </div>
                  <kbd className="text-[10px] text-fg-subtle bg-fill-subtle px-1 py-0.5 rounded font-mono">{t('keys.space')}</kbd>
                </button>
              )}

              {/* Edit in a local text editor (remote files; uploaded back on each save) */}
              {!isLocal && !isRcloneCrypt && !contextMenu.file.is_dir && isTauri() && (
                <button
                  type="button"
                  disabled={isElevated}
                  onClick={() => {
                    const target = contextMenu.file;
                    setContextMenu(null);
                    if (target) openLocalEdit(target.path);
                  }}
                  className="w-full flex items-center gap-2 px-3 py-1.5 hover:bg-fill-hover hover:text-fg transition-colors disabled:opacity-40 disabled:hover:bg-transparent disabled:cursor-not-allowed"
                  title={
                    isElevated
                      ? t('menu.editLocallySudo')
                      : t('menu.editLocallyHint')
                  }
                >
                  <FilePen className="w-3.5 h-3.5 text-emerald-500 dark:text-emerald-400" />
                  <span>{t('menu.editLocally')}</span>
                </button>
              )}

              {/* Dual-Pane Quick Send / Download */}
              {isDualPane && isLocal && (
                <button
                  type="button"
                  onClick={() => handleSendToRemote(contextMenu.file!)}
                  className="w-full flex items-center gap-2 px-3 py-1.5 hover:bg-indigo-600/15 dark:hover:bg-indigo-600/20 text-indigo-600 dark:text-indigo-300 hover:text-indigo-700 dark:hover:text-white transition-colors"
                >
                  <ArrowRight className="w-3.5 h-3.5 text-indigo-500 dark:text-indigo-400" />
                  <span>{t('menu.sendToRemote')}</span>
                </button>
              )}

              {isDualPane && !isLocal && !isK8sVirtual && (
                <button
                  type="button"
                  onClick={() => handleDownloadToLocal(contextMenu.file!)}
                  className="w-full flex items-center gap-2 px-3 py-1.5 hover:bg-indigo-600/15 dark:hover:bg-indigo-600/20 text-indigo-600 dark:text-indigo-300 hover:text-indigo-700 dark:hover:text-white transition-colors"
                >
                  <ArrowLeft className="w-3.5 h-3.5 text-indigo-500 dark:text-indigo-400" />
                  <span>{t('menu.downloadToLocal')}</span>
                </button>
              )}

              {/* Download (Remote only; folders need the native directory picker) */}
              {!isLocal && !isK8sVirtual && (!contextMenu.file.is_dir || isTauri()) && (
                <button
                  type="button"
                  onClick={() => handleDownload(contextMenu.file!)}
                  className="w-full flex items-center gap-2 px-3 py-1.5 hover:bg-fill-hover hover:text-fg transition-colors"
                >
                  <Download className="w-3.5 h-3.5 text-sky-500 dark:text-sky-400" />
                  <span>{contextMenu.file.is_dir ? t('menu.downloadFolderTo') : t('menu.downloadAs')}</span>
                </button>
              )}

              {/* Presigned share link (S3 files only) */}
              {!isLocal && isS3 && !isRcloneCrypt && !contextMenu.file.is_dir && (
                <button
                  type="button"
                  onClick={() => {
                    const target = contextMenu.file;
                    setContextMenu(null);
                    if (target) setShareTarget(target);
                  }}
                  className="w-full flex items-center gap-2 px-3 py-1.5 hover:bg-fill-hover hover:text-fg transition-colors"
                >
                  <Link2 className="w-3.5 h-3.5 text-emerald-500 dark:text-emerald-400" />
                  <span>{t('menu.shareLink')}</span>
                </button>
              )}

              {/* Open a terminal here (remote SFTP folder, Kubernetes pod / container / folder) */}
              {!isLocal && contextMenu.file.is_dir && (isSftp || canUseKubectl(contextMenu.file.path)) && (
                <button
                  type="button"
                  onClick={() => {
                    const dirPath = contextMenu.file?.path;
                    setContextMenu(null);
                    if (dirPath) {
                      openExternalTerminal(dirPath);
                    }
                  }}
                  className="w-full flex items-center gap-2 px-3 py-1.5 hover:bg-fill-hover hover:text-fg transition-colors"
                >
                  <Terminal className="w-3.5 h-3.5 text-fg-muted" />
                  <span>{t('menu.openTerminalHere')}</span>
                </button>
              )}

              {/* Kubernetes pod or container: follow its logs, forward a port */}
              {isK8sVirtual && canUseKubectl(contextMenu.file.path) && (
                <>
                  <button
                    type="button"
                    onClick={() => {
                      const target = contextMenu.file?.path;
                      setContextMenu(null);
                      if (target) openK8sTerminal(target, { kind: 'logs' });
                    }}
                    className="w-full flex items-center gap-2 px-3 py-1.5 hover:bg-fill-hover hover:text-fg transition-colors"
                  >
                    <ScrollText className="w-3.5 h-3.5 text-fg-muted" />
                    <span>{t('k8s.menu.logs')}</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      const target = contextMenu.file?.path;
                      setContextMenu(null);
                      const pod = target && activeProfile ? k8sPodPath(activeProfile, target) : null;
                      if (pod) setPortForwardPod(pod);
                    }}
                    className="w-full flex items-center gap-2 px-3 py-1.5 hover:bg-fill-hover hover:text-fg transition-colors"
                  >
                    <ArrowLeftRight className="w-3.5 h-3.5 text-fg-muted" />
                    <span>{t('k8s.menu.portForward')}</span>
                  </button>
                </>
              )}

              {!isReadOnlyList && (
                <>
              {/* Rename */}
              <button
                type="button"
                onClick={() => {
                  const target = contextMenu.file;
                  setContextMenu(null);
                  if (target) setRenameTarget(target);
                }}
                className="w-full flex items-center justify-between px-3 py-1.5 hover:bg-fill-hover hover:text-fg transition-colors"
              >
                <div className="flex items-center gap-2">
                  <Pencil className="w-3.5 h-3.5 text-amber-500 dark:text-amber-400" />
                  <span>{t('menu.rename')}</span>
                </div>
                <kbd className="text-[10px] text-fg-subtle bg-fill-subtle px-1 py-0.5 rounded font-mono">F2</kbd>
              </button>

              {/* Copy (pasted later in the same storage) */}
              <button
                type="button"
                onClick={() => handleCopy(contextMenu.file!)}
                className="w-full flex items-center justify-between px-3 py-1.5 hover:bg-fill-hover hover:text-fg transition-colors"
              >
                <div className="flex items-center gap-2">
                  <Copy className="w-3.5 h-3.5 text-sky-500 dark:text-sky-400" />
                  <span>{t('menu.copy')}</span>
                </div>
                <kbd className="text-[10px] text-fg-subtle bg-fill-subtle px-1 py-0.5 rounded font-mono">{MOD_KEY}C</kbd>
              </button>

              {/* Duplicate next to the original */}
              <button
                type="button"
                onClick={() => handleDuplicate(contextMenu.file!)}
                className="w-full flex items-center justify-between px-3 py-1.5 hover:bg-fill-hover hover:text-fg transition-colors"
                title={!isLocal && isSftp ? t('menu.duplicateSftpHint') : undefined}
              >
                <div className="flex items-center gap-2">
                  <CopyPlus className="w-3.5 h-3.5 text-sky-500 dark:text-sky-400" />
                  <span>{t('menu.duplicate')}</span>
                </div>
                <kbd className="text-[10px] text-fg-subtle bg-fill-subtle px-1 py-0.5 rounded font-mono">{MOD_KEY}D</kbd>
              </button>

                </>
              )}

              {/* Paste into this folder */}
              {contextMenu.file.is_dir && pasteAvailable && (isLocal || !isReadOnlyListing(activeProfile, contextMenu.file.path)) && (
                <button
                  type="button"
                  onClick={() => handlePaste(contextMenu.file!.path)}
                  className="w-full flex items-center gap-2 px-3 py-1.5 hover:bg-fill-hover hover:text-fg transition-colors"
                >
                  <ClipboardPaste className="w-3.5 h-3.5 text-sky-500 dark:text-sky-400" />
                  <span>{t('menu.pasteInto')}</span>
                </button>
              )}

              {/* Recursive folder size (not for Kubernetes namespaces and pods) */}
              {contextMenu.file.is_dir && (isLocal || !isK8sVirtualListing(activeProfile, contextMenu.file.path)) && (
                <button
                  type="button"
                  onClick={() => handleComputeSize(contextMenu.file!)}
                  className="w-full flex items-center gap-2 px-3 py-1.5 hover:bg-fill-hover hover:text-fg transition-colors"
                >
                  <Calculator className="w-3.5 h-3.5 text-fg-muted" />
                  <span>{t('menu.computeSize')}</span>
                </button>
              )}

              {/* Permissions (Local & SFTP) */}
              {(isLocal || isSftp || (isK8s && !isReadOnlyList)) && (
                <button
                  type="button"
                  onClick={() => {
                    const target = contextMenu.file;
                    setContextMenu(null);
                    if (target) setPermissionsTarget(target);
                  }}
                  className="w-full flex items-center justify-between px-3 py-1.5 hover:bg-fill-hover hover:text-fg transition-colors"
                >
                  <div className="flex items-center gap-2">
                    <KeyRound className="w-3.5 h-3.5 text-indigo-500 dark:text-indigo-400" />
                    <span>{t('menu.permissions')}</span>
                  </div>
                </button>
              )}

              {!isReadOnlyList && (
                <>
              <div className="my-1 border-t border-border-subtle" />

              {/* New Folder inside current dir */}
              <button
                type="button"
                onClick={() => {
                  setActivePane(isLocal ? 'local' : 'remote');
                  setContextMenu(null);
                  setNewFolderModalOpen(true);
                }}
                className="w-full flex items-center gap-2 px-3 py-1.5 hover:bg-fill-hover hover:text-fg transition-colors"
              >
                <FolderPlus className="w-3.5 h-3.5 text-indigo-500 dark:text-indigo-400" />
                <span>{t('menu.newFolder')}</span>
              </button>

              <button
                type="button"
                onClick={openNewFileModal}
                className="w-full flex items-center gap-2 px-3 py-1.5 hover:bg-fill-hover hover:text-fg transition-colors"
              >
                <FilePlus className="w-3.5 h-3.5 text-emerald-500 dark:text-emerald-400" />
                <span>{t('menu.newFile')}</span>
              </button>

              <div className="my-1 border-t border-border-subtle" />

              {/* Delete */}
              <button
                type="button"
                onClick={() => {
                  const target = contextMenu.file;
                  setContextMenu(null);
                  if (target) setDeleteTarget(target);
                }}
                className="w-full flex items-center justify-between px-3 py-1.5 hover:bg-red-500/10 text-red-600 dark:text-red-400 hover:text-red-700 dark:hover:text-red-300 transition-colors"
              >
                <div className="flex items-center gap-2">
                  <Trash2 className="w-3.5 h-3.5 text-red-500 dark:text-red-400" />
                  <span>{t('menu.delete')}</span>
                </div>
                <kbd className="text-[10px] text-red-500/70 dark:text-red-400/60 bg-red-500/10 px-1 py-0.5 rounded font-mono">⌫</kbd>
              </button>
                </>
              )}
            </>
          ) : (
            <>
              {/* Context menu on empty area */}
              {!isLocal && !isReadOnlyList && (
                <button
                  type="button"
                  onClick={handleUploadDialog}
                  className="w-full flex items-center gap-2 px-3 py-1.5 hover:bg-fill-hover hover:text-fg transition-colors"
                >
                  <Upload className="w-3.5 h-3.5 text-indigo-500 dark:text-indigo-400" />
                  <span>{t('menu.uploadFiles')}</span>
                </button>
              )}

              {/* Open a terminal here (current remote SFTP directory, Kubernetes pod or container) */}
              {!isLocal && (isSftp || canUseKubectl(currentPath)) && (
                <button
                  type="button"
                  onClick={() => {
                    setContextMenu(null);
                    openExternalTerminal(currentPath);
                  }}
                  className="w-full flex items-center gap-2 px-3 py-1.5 hover:bg-fill-hover hover:text-fg transition-colors"
                >
                  <Terminal className="w-3.5 h-3.5 text-fg-muted" />
                  <span>{t('menu.openTerminalHere')}</span>
                </button>
              )}

              {/* Inside a Kubernetes pod or container: its logs and port forwarding */}
              {canUseKubectl(currentPath) && (
                <>
                  <button
                    type="button"
                    onClick={() => {
                      setContextMenu(null);
                      openK8sTerminal(currentPath, { kind: 'logs' });
                    }}
                    className="w-full flex items-center gap-2 px-3 py-1.5 hover:bg-fill-hover hover:text-fg transition-colors"
                  >
                    <ScrollText className="w-3.5 h-3.5 text-fg-muted" />
                    <span>{t('k8s.menu.logs')}</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setContextMenu(null);
                      const pod = activeProfile ? k8sPodPath(activeProfile, currentPath) : null;
                      if (pod) setPortForwardPod(pod);
                    }}
                    className="w-full flex items-center gap-2 px-3 py-1.5 hover:bg-fill-hover hover:text-fg transition-colors"
                  >
                    <ArrowLeftRight className="w-3.5 h-3.5 text-fg-muted" />
                    <span>{t('k8s.menu.portForward')}</span>
                  </button>
                </>
              )}

              {!isReadOnlyList && (
                <>
              <button
                type="button"
                onClick={() => {
                  setActivePane(isLocal ? 'local' : 'remote');
                  setContextMenu(null);
                  setNewFolderModalOpen(true);
                }}
                className="w-full flex items-center gap-2 px-3 py-1.5 hover:bg-fill-hover hover:text-fg transition-colors"
              >
                <FolderPlus className="w-3.5 h-3.5 text-indigo-500 dark:text-indigo-400" />
                <span>{t('menu.newFolder')}</span>
              </button>

              <button
                type="button"
                onClick={openNewFileModal}
                className="w-full flex items-center gap-2 px-3 py-1.5 hover:bg-fill-hover hover:text-fg transition-colors"
              >
                <FilePlus className="w-3.5 h-3.5 text-emerald-500 dark:text-emerald-400" />
                <span>{t('menu.newFile')}</span>
              </button>

                </>
              )}

              {pasteAvailable && !isReadOnlyList && (
                <button
                  type="button"
                  onClick={() => handlePaste()}
                  className="w-full flex items-center justify-between px-3 py-1.5 hover:bg-fill-hover hover:text-fg transition-colors"
                >
                  <div className="flex items-center gap-2">
                    <ClipboardPaste className="w-3.5 h-3.5 text-sky-500 dark:text-sky-400" />
                    <span>
                      {clipboard!.entries.length > 1
                        ? t('menu.pasteMany', { count: clipboard!.entries.length })
                        : t('menu.pasteOne', { name: clipboard!.entries[0]?.name ?? '' })}
                    </span>
                  </div>
                  <kbd className="text-[10px] text-fg-subtle bg-fill-subtle px-1 py-0.5 rounded font-mono">{MOD_KEY}V</kbd>
                </button>
              )}

              <button
                type="button"
                onClick={() => {
                  setContextMenu(null);
                  if (isLocal) {
                    refreshLocal();
                  } else {
                    refreshRemote();
                  }
                }}
                className="w-full flex items-center gap-2 px-3 py-1.5 hover:bg-fill-hover hover:text-fg transition-colors"
              >
                <RefreshCw className="w-3.5 h-3.5 text-fg-muted" />
                <span>{t('menu.refresh')}</span>
              </button>
            </>
          )}
        </div>
      )}

      {/* MODAL 1: New folder */}
      {isModalActive && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/60 backdrop-blur-sm animate-in fade-in duration-150">
          <div
            onClick={(e) => e.stopPropagation()}
            className="w-full max-w-sm bg-surface-elevated border border-border-light rounded-xl shadow-2xl p-5 text-fg-secondary"
          >
            <div className="flex items-center justify-between mb-3">
              <div className="flex items-center gap-2">
                <div className="w-8 h-8 rounded-lg bg-indigo-500/10 border border-indigo-500/20 flex items-center justify-center text-indigo-500 dark:text-indigo-400">
                  <FolderPlus className="w-4 h-4" />
                </div>
                <div>
                  <h3 className="text-sm font-semibold text-fg">{t('modals.newFolder.title')}</h3>
                  <p className="text-[11px] text-fg-muted truncate max-w-[220px]">
                    {t('modals.in', { path: currentPath })}
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setNewFolderModalOpen(false)}
                className="p-1 rounded text-fg-subtle hover:text-fg transition-colors"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            {!isLocal && <ProfileReminder profile={activeProfile} />}
            {modalError && (
              <div className="mb-3 p-2 rounded bg-red-500/10 border border-red-500/20 text-red-600 dark:text-red-400 text-xs flex items-center gap-2">
                <AlertTriangle className="w-4 h-4 flex-shrink-0" />
                <span>{modalError}</span>
              </div>
            )}

            <form onSubmit={handleCreateFolderSubmit}>
              <div className="mb-4">
                <label className="block text-xs font-medium text-fg-muted mb-1.5">
                  {t('modals.newFolder.label')}
                </label>
                <input
                  type="text"
                  autoFocus
                  autoCapitalize="none"
                  autoCorrect="off"
                  spellCheck={false}
                  value={newFolderNameInput}
                  onChange={(e) => setNewFolderNameInput(e.target.value)}
                  placeholder={t('modals.newFolder.placeholder')}
                  className="w-full px-3 py-1.5 rounded-lg bg-surface-muted border border-border-light text-xs text-fg placeholder-fg-subtle focus:outline-none focus:border-indigo-500 focus:ring-1 focus:ring-indigo-500 font-mono"
                />
              </div>

              <div className="flex items-center justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setNewFolderModalOpen(false)}
                  disabled={isSubmitting}
                  className="px-3 py-1.5 rounded-md hover:bg-fill-hover text-xs text-fg-muted hover:text-fg transition-colors disabled:opacity-50"
                >
                  {t('actions.cancel', { ns: 'common' })}
                </button>
                <button
                  type="submit"
                  disabled={isSubmitting || !newFolderNameInput.trim()}
                  className="px-3 py-1.5 rounded-md bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-medium transition-colors flex items-center gap-1.5 disabled:opacity-50"
                >
                  {isSubmitting && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                  <span>{t('modals.create')}</span>
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* MODAL: New file */}
      {isNewFileOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/60 backdrop-blur-sm animate-in fade-in duration-150">
          <div
            onClick={(e) => e.stopPropagation()}
            onKeyDown={(e) => {
              e.stopPropagation();
              if (e.key === 'Escape') setNewFileOpen(false);
            }}
            className="w-full max-w-sm bg-surface-elevated border border-border-light rounded-xl shadow-2xl p-5 text-fg-secondary"
          >
            <div className="flex items-center justify-between mb-3">
              <div className="flex items-center gap-2">
                <div className="w-8 h-8 rounded-lg bg-emerald-500/10 border border-emerald-500/20 flex items-center justify-center text-emerald-600 dark:text-emerald-400">
                  <FilePlus className="w-4 h-4" />
                </div>
                <div>
                  <h3 className="text-sm font-semibold text-fg">{t('modals.newFile.title')}</h3>
                  <p className="text-[11px] text-fg-muted truncate max-w-[220px]">
                    {t('modals.in', { path: currentPath })}
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setNewFileOpen(false)}
                className="p-1 rounded text-fg-subtle hover:text-fg transition-colors"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            {!isLocal && <ProfileReminder profile={activeProfile} />}
            {modalError && (
              <div className="mb-3 p-2 rounded bg-red-500/10 border border-red-500/20 text-red-600 dark:text-red-400 text-xs flex items-center gap-2">
                <AlertTriangle className="w-4 h-4 flex-shrink-0" />
                <span>{modalError}</span>
              </div>
            )}

            <form onSubmit={handleCreateFileSubmit}>
              <div className="mb-4">
                <label className="block text-xs font-medium text-fg-muted mb-1.5">
                  {t('modals.newFile.label')}
                </label>
                <input
                  type="text"
                  autoFocus
                  autoCapitalize="none"
                  autoCorrect="off"
                  spellCheck={false}
                  value={newFileNameInput}
                  onChange={(e) => setNewFileNameInput(e.target.value)}
                  placeholder={t('modals.newFile.placeholder')}
                  className="w-full px-3 py-1.5 rounded-lg bg-surface-muted border border-border-light text-xs text-fg placeholder-fg-subtle focus:outline-none focus:border-emerald-500 focus:ring-1 focus:ring-emerald-500 font-mono"
                />
              </div>

              <div className="flex items-center justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setNewFileOpen(false)}
                  disabled={isSubmitting}
                  className="px-3 py-1.5 rounded-md hover:bg-fill-hover text-xs text-fg-muted hover:text-fg transition-colors disabled:opacity-50"
                >
                  {t('actions.cancel', { ns: 'common' })}
                </button>
                <button
                  type="submit"
                  disabled={isSubmitting || !newFileNameInput.trim()}
                  className="px-3 py-1.5 rounded-md bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-medium transition-colors flex items-center gap-1.5 disabled:opacity-50"
                >
                  {isSubmitting && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                  <span>{t('modals.create')}</span>
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* MODAL 2: Rename */}
      {portForwardPod && (
        <DialogBoundary area="port-forward" onClose={() => setPortForwardPod(null)}>
          <K8sPortForwardModal
            podName={portForwardPod.split('/').filter(Boolean).pop() ?? portForwardPod}
            onCancel={() => setPortForwardPod(null)}
            onSubmit={(localPort, remotePort) => {
              const pod = portForwardPod;
              setPortForwardPod(null);
              openK8sTerminal(pod, { kind: 'portForward', localPort, remotePort });
            }}
          />
        </DialogBoundary>
      )}

      {renameTarget && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/60 backdrop-blur-sm animate-in fade-in duration-150">
          <div
            onClick={(e) => e.stopPropagation()}
            className="w-full max-w-sm bg-surface-elevated border border-border-light rounded-xl shadow-2xl p-5 text-fg-secondary"
          >
            <div className="flex items-center justify-between mb-3">
              <div className="flex items-center gap-2">
                <div className="w-8 h-8 rounded-lg bg-amber-500/10 border border-amber-500/20 flex items-center justify-center text-amber-600 dark:text-amber-400">
                  <Pencil className="w-4 h-4" />
                </div>
                <div>
                  <h3 className="text-sm font-semibold text-fg">{t('modals.rename.title')}</h3>
                  <p className="text-[11px] text-fg-muted truncate max-w-[220px]">
                    {t('modals.rename.current', { name: renameTarget.name })}
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setRenameTarget(null)}
                className="p-1 rounded text-fg-subtle hover:text-fg transition-colors"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            {!isLocal && <ProfileReminder profile={activeProfile} />}
            {modalError && (
              <div className="mb-3 p-2 rounded bg-red-500/10 border border-red-500/20 text-red-600 dark:text-red-400 text-xs flex items-center gap-2">
                <AlertTriangle className="w-4 h-4 flex-shrink-0" />
                <span>{modalError}</span>
              </div>
            )}

            <form onSubmit={handleRenameSubmit}>
              <div className="mb-4">
                <label className="block text-xs font-medium text-fg-muted mb-1.5">
                  {t('modals.rename.label')}
                </label>
                <input
                  type="text"
                  autoFocus
                  autoCapitalize="none"
                  autoCorrect="off"
                  spellCheck={false}
                  value={renameInput}
                  onChange={(e) => setRenameInput(e.target.value)}
                  className="w-full px-3 py-1.5 rounded-lg bg-surface-muted border border-border-light text-xs text-fg placeholder-fg-subtle focus:outline-none focus:border-amber-500 focus:ring-1 focus:ring-amber-500 font-mono"
                />
              </div>

              <div className="flex items-center justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setRenameTarget(null)}
                  disabled={isSubmitting}
                  className="px-3 py-1.5 rounded-md hover:bg-fill-hover text-xs text-fg-muted hover:text-fg transition-colors disabled:opacity-50"
                >
                  {t('actions.cancel', { ns: 'common' })}
                </button>
                <button
                  type="submit"
                  disabled={isSubmitting || !renameInput.trim() || renameInput.trim() === renameTarget.name}
                  className="px-3 py-1.5 rounded-md bg-amber-600 hover:bg-amber-500 text-white text-xs font-medium transition-colors flex items-center gap-1.5 disabled:opacity-50"
                >
                  {isSubmitting && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                  <span>{t('modals.rename.submit')}</span>
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* MODAL 3: Confirm deletion */}
      {deleteTarget && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/60 backdrop-blur-sm animate-in fade-in duration-150">
          <div
            onClick={(e) => e.stopPropagation()}
            className="w-full max-w-sm bg-surface-elevated border border-red-500/30 rounded-xl shadow-2xl p-5 text-fg-secondary"
          >
            <div className="flex items-center gap-3 mb-3">
              <div className="w-10 h-10 rounded-full bg-red-500/10 border border-red-500/20 flex items-center justify-center text-red-500 dark:text-red-400 flex-shrink-0">
                <Trash2 className="w-5 h-5" />
              </div>
              <div className="min-w-0">
                <h3 className="text-sm font-semibold text-fg">{deleteTarget.is_dir ? t('modals.delete.titleFolder') : t('modals.delete.titleFile')}</h3>
                <p className="text-xs text-fg-muted truncate max-w-[220px] font-mono mt-0.5">
                  {deleteTarget.name}
                </p>
              </div>
            </div>

            {deleteTarget.is_dir ? (
              <div className="mb-4 bg-amber-500/10 border border-amber-500/25 dark:border-amber-500/20 p-3 rounded-lg text-xs space-y-1.5">
                <div className="flex items-center gap-1.5 font-medium text-amber-700 dark:text-amber-300">
                  <AlertTriangle className="w-4 h-4 text-amber-600 dark:text-amber-400 flex-shrink-0" />
                  <span>{t('modals.delete.recursive')}</span>
                </div>
                {deleteItemCount !== null && (
                  <p className="text-[11px] text-fg-secondary">
                    {deleteItemCount === 0 ? (
                      <span className="text-fg-muted">{t('modals.delete.folderEmpty')}</span>
                    ) : (
                      <span className="text-amber-700 dark:text-amber-200">
                        <Trans
                          t={t}
                          i18nKey="modals.delete.folderContains"
                          count={deleteItemCount}
                          components={{ strong: <strong className="font-semibold text-fg" /> }}
                        />
                      </span>
                    )}
                  </p>
                )}
                <p className="text-fg-muted text-[11px] leading-relaxed">
                  <Trans t={t} i18nKey="modals.delete.folderWarning" components={{ danger: dangerText }} />
                </p>
              </div>
            ) : (
              <p className="text-xs text-fg-muted mb-4 bg-fill-subtle p-2.5 rounded-lg border border-border-subtle">
                <Trans
                  t={t}
                  i18nKey={isLocal ? 'modals.delete.fileWarningLocal' : 'modals.delete.fileWarningRemote'}
                  components={{ danger: dangerText }}
                />
              </p>
            )}

            {!isLocal && <ProfileReminder profile={activeProfile} />}
            {modalError && (
              <div className="mb-3 p-2 rounded bg-red-500/10 border border-red-500/20 text-red-600 dark:text-red-400 text-xs flex items-center gap-2">
                <AlertTriangle className="w-4 h-4 flex-shrink-0" />
                <span>{modalError}</span>
              </div>
            )}

            <div className="flex items-center justify-end gap-2">
              <button
                type="button"
                onClick={() => setDeleteTarget(null)}
                disabled={isSubmitting}
                className="px-3 py-1.5 rounded-md hover:bg-fill-hover text-xs text-fg-muted hover:text-fg transition-colors disabled:opacity-50"
              >
                {t('actions.cancel', { ns: 'common' })}
              </button>
              <button
                type="button"
                onClick={handleDeleteSubmit}
                disabled={isSubmitting}
                className="px-3.5 py-1.5 rounded-md bg-red-600 hover:bg-red-500 text-white text-xs font-medium transition-colors flex items-center gap-1.5 disabled:opacity-50 shadow-sm shadow-red-500/20 dark:shadow-red-900/50"
              >
                {isSubmitting && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                <span>{t('modals.delete.submit')}</span>
              </button>
            </div>
          </div>
        </div>
      )}

      {/* MODAL 4: Permissions */}
      <DialogBoundary area="permissions" onClose={() => setPermissionsTarget(null)}>
        <PermissionsModal
          file={permissionsTarget}
          isOpen={Boolean(permissionsTarget)}
          isLocal={isLocal}
          profile={isLocal ? undefined : activeProfile}
          profileId={activeProfileId}
          directoryFiles={files}
          onClose={() => setPermissionsTarget(null)}
          onSave={handleSavePermissions}
        />
      </DialogBoundary>
      <DialogBoundary area="share-link" onClose={() => setShareTarget(null)}>
        <ShareLinkModal
          file={shareTarget}
          profileId={activeProfileId ?? undefined}
          endpoint={activeProfile?.endpoint}
          onClose={() => setShareTarget(null)}
        />
      </DialogBoundary>
    </div>
  );
};
