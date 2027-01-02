import { create } from 'zustand';
import { useShallow } from 'zustand/react/shallow';
import { ask } from '@tauri-apps/plugin-dialog';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { ChangePrompt, ConnectionProfile, FileEntry, HistoryFileFailure, K8sTerminalAction, HistorySettings, LocalEditAction, LocalEditInfo, NavigationError, SudoCapability, TransferGroup, TransferItem, UpdateCheckResult, UpdateInstallPhase } from '../types';
import {
  ResolvedTheme,
  ThemePreference,
  applyThemeToDocument,
  getSystemPrefersDark,
  loadThemePreference,
  resolveTheme,
  saveThemePreference,
} from '../lib/theme';
import type { SettingsSection } from '../lib/settingsSections';
import {
  LanguagePreference,
  SupportedLanguage,
  getSystemLocales,
  loadLanguagePreference,
  resolveLanguage,
  saveLanguagePreference,
} from '../i18n/language';
import i18n, { changeLanguage } from '../i18n';
import { MOCK_REMOTE_FILES } from '../data/mockData';
import { editInvalidatesSession, sessionsToDrop } from '../lib/profileSharing';
import { normalizeFolderName } from '../lib/profileFolders';
import { storageApi, BackendTransferProgress, isCancelledError, isPermissionDeniedError, isTauri, SftpConnectParams } from '../services/storageApi';
import { closeSessionsWarning, removeLocalEdit, shouldRefreshAfterSync, upsertLocalEdit } from '../lib/localEdits';
import {
  SnoozeDuration,
  UpdateSnooze,
  clearSnooze,
  createSnooze,
  isUpdateSnoozed,
  loadSnooze,
  normalizeVersion,
  saveSnooze,
} from '../lib/updateSnooze';
import { buildCopyName, buildNewFolderPath, joinChildPath, buildRenamePath, canOpenTerminal, parentPath, resolveTerminalTargetPath } from '../lib/pathUtils';
import { storageNamespaceKey } from '../lib/s3Utils';
import { isConnectableProfile, isK8sPodOrBelow } from '../lib/k8sPaths';
import {
  findFileDirCollisions,
  folderDestination,
  localDestinationName,
  withSafeLocalDestination,
  isGroupSettled,
  listingToRefresh,
  needsConflictPlanning,
  planFolderTransfer,
  shouldRefreshAfterSettle,
} from '../lib/transferGroups';
import {
  applyProgress,
  generateTransferId,
  isFinishedStatus,
  canRetry,
  prepareRetry,
} from '../lib/transferQueue';
import { LiveTransfers } from '../lib/liveTransfers';
import {
  KUBERNETES_TRANSFER_LIMIT,
  loadTransferLimit,
  parseTransferLimit,
  saveTransferLimit,
} from '../lib/transferLimit';
import {
  ConflictDecision,
  ConflictPrompt,
  NameSet,
  TransferRequest,
  planTransferBatch,
  splitDestination,
} from '../lib/transferConflicts';
import { errorMessage } from '../i18n/errors';
import { isBackendError } from '../lib/backendError';
import { toStoredError } from '../lib/history';
import { recordOperation, setHistoryRecordedListener, setHistoryRecording, trackTransfers } from '../services/historyRecorder';
import { logger } from '../lib/logger';

export interface ActiveDragState {
  source: 'local' | 'remote';
  files: FileEntry[];
  currentX: number;
  currentY: number;
  isDragging: boolean;
  hoverPane: 'local' | 'remote' | null;
  hoverFolderPath: string | null;
}

export type { TransferRequest };
export type TransferConflictPrompt = ConflictPrompt;

type Pane = 'local' | 'remote';

/** Entries copied with "Copier"; they can only be pasted into a pane of the same storage. */
export interface ExplorerClipboard {
  pane: Pane;
  /** Remote session the entries belong to; null for the local filesystem. */
  profileId: string | null;
  /** Namespace signature at copy time so mode/bucket changes invalidate stale paths. */
  namespace: string | null;
  entries: Pick<FileEntry, 'name' | 'path' | 'is_dir'>[];
}

export interface CopySecretsFrom {
  main?: string;
  bastion?: string;
  proxy?: string;
  /** Profile whose rclone `crypt` passwords are copied. */
  cryptProfileId?: string;
}

/** Passwords of an rclone `crypt` remote, saved together in the OS keyring. */
export interface CryptSecrets {
  /** Empty: both are deleted. */
  password: string;
  /** rclone's optional `password2`. */
  salt: string;
}

/** Saves the passwords of `profileId`, leaving none of the previous ones. */
async function storeCryptSecrets(profileId: string, { password, salt }: CryptSecrets): Promise<void> {
  const entries = [['crypt', password], ['crypt-salt', password && salt]] as const;
  for (const [suffix, value] of entries) {
    if (value) await storageApi.saveSecret(`${profileId}:${suffix}`, value);
    else await storageApi.deleteSecret(`${profileId}:${suffix}`);
  }
}

interface OrbitState {
  // Profiles
  profiles: ConnectionProfile[];
  activeProfileId: string;
  loadPersistedProfiles: () => Promise<void>;
  setActiveProfile: (id: string) => Promise<void>;
  addProfile: (
    profile: ConnectionProfile,
    secret?: string,
    bastionSecret?: string,
    proxySecret?: string,
    copySecretsFrom?: CopySecretsFrom,
    cryptSecrets?: CryptSecrets
  ) => Promise<void>;
  importProfiles: (profiles: ConnectionProfile[]) => Promise<number>;
  updateProfile: (
    profile: ConnectionProfile,
    secret?: string,
    bastionSecret?: string,
    proxySecret?: string,
    /** Absent: the saved passwords are kept. */
    cryptSecrets?: CryptSecrets
  ) => Promise<void>;
  deleteProfile: (id: string) => Promise<void>;
  /** Drops the local customisations of a shared profile, then reloads profiles. */
  resetProfileOverride: (id: string) => Promise<void>;
  /** Reloads profile definitions (e.g. after changing shared sources), keeping connection status. */
  refreshProfiles: () => Promise<void>;
  /**
   * Moves profiles to a sidebar folder (`undefined` = top level) without touching their sessions.
   * Also used to rename or dissolve a folder.
   */
  moveProfilesToFolder: (ids: string[], folder: string | undefined) => Promise<void>;
  isSharedSourcesModalOpen: boolean;
  setSharedSourcesModalOpen: (open: boolean) => void;
  /** Section shown by the settings dialog, `null` when it is closed. */
  settingsSection: SettingsSection | null;
  openSettings: (section?: SettingsSection) => void;
  closeSettings: () => void;
  connectProfile: (profileId: string, secret?: string) => Promise<void>;
  disconnectProfile: (id: string) => Promise<void>;

  // Editing / duplicating profile modal state
  editingProfile: ConnectionProfile | null;
  setEditingProfile: (profile: ConnectionProfile | null) => void;
  duplicatingProfile: ConnectionProfile | null;
  setDuplicatingProfile: (profile: ConnectionProfile | null) => void;

  // Connection state & error
  isConnecting: boolean;
  connectionError: string | null;
  clearConnectionError: () => void;
  isElevated: boolean;
  sudoCapability: SudoCapability;
  remoteNavigationError: NavigationError | null;
  localNavigationError: NavigationError | null;
  clearNavigationError: (pane: 'remote' | 'local') => void;
  elevateActiveSession: (targetPath?: string) => Promise<void>;

  // Active Pane (for keyboard shortcuts and Quick Look)
  activePane: 'remote' | 'local';
  setActivePane: (pane: 'remote' | 'local') => void;

  // Remote Explorer
  currentPath: string;
  setCurrentPath: (path: string) => Promise<void>;
  remoteFiles: FileEntry[];
  isLoadingFiles: boolean;
  getRemoteFiles: () => FileEntry[];
  selectedRemotePath: string | null;
  selectedRemotePaths: string[];
  selectRemoteFile: (path: string, multi?: boolean) => void;
  clearRemoteSelection: () => void;
  refreshRemote: () => Promise<void>;
  openExternalTerminal: (remotePath?: string) => Promise<void>;
  /** Kubernetes: opens a kubectl shell, log stream or port forward for the pod at `remotePath`. */
  openK8sTerminal: (remotePath: string, action: K8sTerminalAction) => Promise<void>;
  createRemoteFolder: (folderName: string) => Promise<void>;
  renameRemoteItem: (oldPath: string, newName: string) => Promise<void>;
  deleteRemoteItem: (path: string, isDir: boolean) => Promise<void>;
  createRemoteFile: (fileName: string) => Promise<void>;

  // Local Explorer (for Dual Pane)
  localPath: string;
  setLocalPath: (path: string) => Promise<void>;
  localFiles: FileEntry[];
  isLoadingLocalFiles: boolean;
  getLocalFiles: () => FileEntry[];
  selectedLocalPath: string | null;
  selectedLocalPaths: string[];
  selectLocalFile: (path: string, multi?: boolean) => void;
  clearLocalSelection: () => void;
  refreshLocal: () => Promise<void>;
  createLocalFolder: (folderName: string) => Promise<void>;
  renameLocalItem: (oldPath: string, newName: string) => Promise<void>;
  deleteLocalItem: (path: string, isDir?: boolean) => Promise<void>;
  createLocalFile: (fileName: string) => Promise<void>;

  // Copy / paste within the same storage (server-side for remote panes)
  clipboard: ExplorerClipboard | null;
  copyToClipboard: (pane: Pane, entries: FileEntry[]) => void;
  canPaste: (pane: Pane) => boolean;
  pasteClipboard: (pane: Pane, destDir?: string) => Promise<void>;
  duplicateItems: (pane: Pane, entries: FileEntry[]) => Promise<void>;

  // View state
  isDualPane: boolean;
  toggleDualPane: () => void;
  searchQuery: string;
  setSearchQuery: (query: string) => void;

  // Theme
  theme: ThemePreference;
  resolvedTheme: ResolvedTheme;
  setTheme: (theme: ThemePreference) => void;
  syncSystemTheme: () => void;

  // UI language
  language: LanguagePreference;
  resolvedLanguage: SupportedLanguage;
  setLanguage: (language: LanguagePreference) => void;
  syncSystemLanguage: () => void;

  // Quick Look modal
  quickLookFile: FileEntry | null;
  setQuickLookFile: (file: FileEntry | null) => void;
  toggleQuickLook: () => void;

  // Transfers
  transfers: TransferItem[];
  isTransferDrawerOpen: boolean;
  toggleTransferDrawer: () => void;
  setTransferDrawerOpen: (open: boolean) => void;
  transferDrawerTab: 'transfers' | 'history';
  setTransferDrawerTab: (tab: 'transfers' | 'history') => void;
  /** Opens the drawer on the history tab, or closes it when the history is already shown. */
  toggleHistory: () => void;
  pauseTransfer: (id: string) => void;
  resumeTransfer: (id: string) => void;
  cancelTransfer: (id: string) => void;
  /** Re-queues a failed transfer; it resumes where the failed attempt stopped when possible. */
  retryTransfer: (id: string) => void;
  clearCompletedTransfers: () => void;
  /** Number of transfers running at the same time. */
  transferLimit: number;
  /** Applies at once; when lowered, the running transfers go on to their end. */
  setTransferLimit: (limit: number) => void;
  /** Starts queued transfers within the available concurrency slots. */
  processTransferQueue: () => void;
  uploadFile: (localPath: string, remotePath: string, fileName: string) => Promise<void>;
  downloadFile: (remotePath: string, localPath: string, fileName: string) => Promise<void>;
  /**
   * Enqueues a batch of transfers. Unless `checkConflicts` is false, existing destination
   * files are detected first and the user is asked to replace, skip or keep both.
   */
  enqueueTransfers: (
    requests: TransferRequest[],
    /** `profileId` defaults to the active profile at call time. */
    options?: {
      checkConflicts?: boolean;
      profileId?: string;
      /** The user already approved this change (see `confirmRemoteChange`). */
      confirmed?: boolean;
    }
  ) => Promise<void>;
  /**
   * Transfers a whole folder: walks the source, asks about conflicts if the destination folder
   * already exists, creates the directory tree, then enqueues one transfer per file.
   */
  enqueueFolder: (params: {
    direction: TransferItem['direction'];
    /** The folder itself on the source side. */
    sourcePath: string;
    /** Directory on the destination side the folder is copied into. */
    destDir: string;
    name: string;
    /** Defaults to the active profile at call time. */
    profileId?: string;
    /** The user already approved this change (see `confirmRemoteChange`). */
    confirmed?: boolean;
  }) => Promise<void>;
  transferGroups: TransferGroup[];
  pauseTransferGroup: (groupId: string) => void;
  resumeTransferGroup: (groupId: string) => void;
  cancelTransferGroup: (groupId: string) => void;
  /** Re-queues the failed files of a folder transfer. */
  retryTransferGroup: (groupId: string) => void;
  transferConflict: TransferConflictPrompt | null;
  /** Answers the current conflict prompt; `null` cancels the whole batch. */
  resolveTransferConflict: (decision: ConflictDecision | null) => void;

  /** Changes waiting for approval, the first one being shown. */
  changePrompts: ChangePrompt[];
  /** Asks before a change if the connection has `confirmChanges`; resolves to `true` to go ahead. */
  confirmRemoteChange: (
    profileId: string | null | undefined,
    change: Omit<ChangePrompt, 'id' | 'profileId'>
  ) => Promise<boolean>;
  resolveChangePrompt: (id: number, confirmed: boolean) => void;

  // Action history (opt-in)
  /** null until loaded from the backend. */
  historySettings: HistorySettings | null;
  /** Bumped after each recorded entry, so the history view refreshes. */
  historyRevision: number;
  loadHistorySettings: () => Promise<void>;
  /** Saves the settings; `clearExisting` also deletes the recorded entries. */
  saveHistorySettings: (settings: HistorySettings, clearExisting?: boolean) => Promise<void>;
  /** Deletes the recorded entries, keeping the settings. */
  clearHistory: () => Promise<void>;

  // Local edits: remote files opened in a local editor, uploaded back on each save
  localEdits: LocalEditInfo[];
  /** Conflicts postponed with "Plus tard"; a new conflict event for the file shows it again. */
  dismissedLocalEditConflicts: string[];
  loadLocalEdits: () => Promise<void>;
  openLocalEdit: (remotePath: string) => Promise<void>;
  resolveLocalEdit: (id: string, action: LocalEditAction) => Promise<void>;
  closeLocalEdit: (id: string) => Promise<void>;
  dismissLocalEditConflict: (id: string) => void;
  applyLocalEditStatus: (info: LocalEditInfo) => void;
  applyLocalEditClosed: (id: string) => void;
  /** Asks before ending the local edits of a profile (all profiles when omitted). */
  confirmCloseLocalEdits: (profileId?: string) => Promise<boolean>;

  // Dual-Pane Pointer Drag and Drop State
  activeDrag: ActiveDragState | null;
  setActiveDrag: (drag: ActiveDragState | null) => void;

  // Modals
  isNewConnectionModalOpen: boolean;
  setNewConnectionModalOpen: (open: boolean) => void;
  /** Folder pre-filled in the new connection form (set by `openNewConnectionInFolder`). */
  newConnectionFolder: string | undefined;
  openNewConnectionInFolder: (folder: string) => void;
  isExportModalOpen: boolean;
  setExportModalOpen: (open: boolean) => void;
  isImportModalOpen: boolean;
  setImportModalOpen: (open: boolean) => void;
  isNewFolderModalOpen: boolean;
  setNewFolderModalOpen: (open: boolean) => void;

  // Updates
  availableUpdate: UpdateCheckResult | null;
  isCheckingUpdate: boolean;
  isUpdateModalOpen: boolean;
  updateCheckError: string | null;
  lastUpdateCheckTime: number;
  /** Persisted "remind me later" choice, bound to one release version. */
  updateSnooze: UpdateSnooze | null;
  /** Version whose prompt was closed without a choice: not shown again during this session. */
  dismissedUpdateVersion: string | null;
  /** True while an in-app update downloads or installs; background checks are suspended. */
  isInstallingUpdate: boolean;
  /** Kept here, not in the dialog: the install goes on in the backend if the dialog crashes. */
  updateInstallPhase: UpdateInstallPhase;
  setUpdateInstallPhase: (phase: UpdateInstallPhase) => void;
  checkForUpdates: (notifyIfUpToDate?: boolean) => Promise<void>;
  setUpdateModalOpen: (open: boolean) => void;
  /** Closes the prompt; automatic checks will not reopen it for this version until restart. */
  dismissUpdate: () => void;
  snoozeUpdate: (duration: SnoozeDuration) => void;
  clearUpdateSnooze: () => void;
}

/** Whether an automatic (non user-initiated) check may open the update prompt. */
function shouldAutoPromptUpdate(state: OrbitState, result: UpdateCheckResult | null): boolean {
  if (!result?.has_update) return false;
  const version = normalizeVersion(result.latest_version);
  if (state.dismissedUpdateVersion === version) return false;
  return !isUpdateSnoozed(state.updateSnooze, version, Date.now());
}

let remoteNavGen = 0;
let localNavGen = 0;
// Profiles whose in-memory `useSudo: true` comes from a runtime sudo elevation, not from the
// saved definition. Reloading profiles must neither drop those sessions nor reset the flag.
const elevatedProfileIds = new Set<string>();

/**
 * The profile as saved: drops a runtime sudo elevation, which lives in memory only. Use it
 * wherever a profile is copied into a definition (edit form, duplicate, export).
 */
export function savedProfileDefinition(profile: ConnectionProfile): ConnectionProfile {
  return elevatedProfileIds.has(profile.id) ? { ...profile, useSudo: false } : profile;
}

// ─── Transfers ────────────────────────────────────────────────────────────────

type StoreSet = (fn: (state: OrbitState) => Partial<OrbitState>) => void;
type StoreGet = () => OrbitState;

/** Cancellations requested before the backend registered the transfer. */
const pendingCancels = new Set<string>();

/** Pauses requested before the backend registered the transfer: asked again once it progresses. */
const pendingPauses = new Set<string>();

function requestCancel(id: string) {
  pendingPauses.delete(id);
  // The transfer may not be registered on the Rust side yet: retry as soon
  // as the first progress event arrives.
  pendingCancels.add(id);
  storageApi.cancelTransfer(id).catch(() => {});
}

/**
 * State of the transfers while they run. `transfers` in the store is a copy for the interface and
 * the history, refreshed at most every `PUBLISH_INTERVAL_MS`: publishing each step of each file
 * would redraw the interface thousands of times per second.
 *
 * Outside of `runTransfer` and `processTransferQueue`, read the list with `latestTransfers` and
 * replace it with `setTransfers`: both publish the pending updates first, so an action never
 * works on an outdated state.
 */
const live = new LiveTransfers();
const PUBLISH_INTERVAL_MS = 100;
let publishTimer: ReturnType<typeof setTimeout> | null = null;
let lastPublishAt = -Infinity;

function publishTransfers() {
  if (publishTimer !== null) clearTimeout(publishTimer);
  publishTimer = null;
  const transfers = live.publish();
  if (!transfers) return;
  lastPublishAt = performance.now();
  useOrbitStore.setState({ transfers });
}

/** Publishes now if nothing was published lately, otherwise once the interval has elapsed. */
function schedulePublish() {
  if (publishTimer !== null) return;
  const wait = lastPublishAt + PUBLISH_INTERVAL_MS - performance.now();
  if (wait <= 0) publishTransfers();
  else publishTimer = setTimeout(publishTransfers, wait);
}

function latestTransfers(get: StoreGet): TransferItem[] {
  publishTransfers();
  return get().transfers;
}

/** Store update that replaces `transfers`; visible at once, and taken into account by `live`. */
function setTransfers(set: StoreSet, fn: (state: OrbitState) => Partial<OrbitState>) {
  publishTransfers();
  set(fn);
  live.sync(useOrbitStore.getState().transfers);
}

/** Update of a running transfer, published with the next batch. */
function updateLiveTransfer(id: string, change: (tx: TransferItem) => TransferItem) {
  if (live.update(id, change)) schedulePublish();
}

function updateTransfer(
  set: StoreSet,
  id: string,
  patch: Partial<TransferItem>,
  onlyIfStatus?: TransferItem['status'][]
) {
  setTransfers(set, (state) => ({
    transfers: state.transfers.map((tx) =>
      tx.id === id && (!onlyIfStatus || onlyIfStatus.includes(tx.status)) ? { ...tx, ...patch } : tx
    ),
  }));
}

type EnqueueParams = TransferRequest & { groupId?: string; totalBytes?: number };

/**
 * Builds the queue items for a batch, newest first like the store list: the first request
 * stays the first one started (see pickTransfersToStart).
 */
function buildTransferItems(get: StoreGet, batch: EnqueueParams[], profileId: string): TransferItem[] {
  const profile = get().profiles.find((p) => p.id === profileId);
  return batch.map((params) => buildTransferItem(params, profileId, profile)).reverse();
}

function buildTransferItem(
  params: EnqueueParams,
  profileId: string,
  profile: ConnectionProfile | undefined
): TransferItem {
  return {
    id: generateTransferId(),
    profileId,
    serverName: profile?.name || 'SFTP Server',
    serverType: profile?.type || 'sftp',
    direction: params.direction,
    localPath: params.localPath,
    remotePath: params.remotePath,
    fileName: params.fileName,
    groupId: params.groupId,
    bytesTransferred: 0,
    totalBytes: params.totalBytes ?? 0,
    speedBps: 0,
    status: 'queued',
  };
}

/**
 * Adds a batch to the queue in a single store update (one copy of the list and one render,
 * even for a folder of thousands of files), then starts what can start.
 */
function enqueueTransferBatch(set: StoreSet, get: StoreGet, batch: EnqueueParams[], profileId: string) {
  if (batch.length === 0) return;
  const items = buildTransferItems(get, batch, profileId);
  setTransfers(set, (state) => ({
    transfers: [...items, ...state.transfers],
    isTransferDrawerOpen: true,
    transferDrawerTab: 'transfers',
  }));
  get().processTransferQueue();
}

/** Resolver of the conflict prompt currently shown, if any. */
let conflictResolver: ((decision: ConflictDecision | null) => void) | null = null;
/** Folder transfer that owns the current prompt, so cancelling the folder can close it. */
let conflictGroupId: string | null = null;
/** Profile of the batch currently asking or planning conflicts. */
let conflictProfileId: string | null = null;
/** Batches are planned one at a time so their conflict prompts never overlap. */
let batchChain: Promise<void> = Promise.resolve();

function askConflict(
  set: StoreSet,
  prompt: TransferConflictPrompt,
  groupId?: string,
  profileId?: string
): Promise<ConflictDecision | null> {
  return new Promise((resolve) => {
    conflictResolver = resolve;
    conflictGroupId = groupId ?? null;
    conflictProfileId = profileId ?? null;
    set(() => ({ transferConflict: prompt }));
  });
}

const trimDir = (dir: string, remote: boolean) => dir.replace(remote ? /\/+$/ : /[/\\]+$/, '');

/** Destinations of transfers still queued or running in `dir`. */
function pendingDestinations(
  transfers: TransferItem[],
  direction: TransferItem['direction'],
  dir: string,
  profileId: string
): string[] {
  const remote = direction === 'upload';
  const names: string[] = [];
  for (const tx of transfers) {
    if (isFinishedStatus(tx.status) || tx.direction !== direction) continue;
    if (remote && tx.profileId !== profileId) continue;
    const dest = splitDestination(tx);
    if (trimDir(dest.dir, remote) === trimDir(dir, remote)) names.push(dest.name);
  }
  return names;
}

/**
 * Names already taken in `dir`: a fresh listing plus destinations of pending transfers.
 * The listing is always re-read (the pane's cached listing can miss a transfer that has
 * just completed), and pending transfers are sampled before and after it so a transfer
 * finishing during the listing is never missed.
 */
async function loadTakenNames(
  get: StoreGet,
  direction: TransferItem['direction'],
  dir: string,
  profileId: string
): Promise<NameSet> {
  const pendingBefore = pendingDestinations(latestTransfers(get), direction, dir, profileId);
  let names: string[] = [];
  try {
    const entries =
      direction === 'upload'
        ? await storageApi.listDir(profileId, dir)
        : (await storageApi.listLocalDir(dir)).entries;
    names = entries.map((e) => e.name);
  } catch {
    // Missing or unreadable directory: no known conflict, the transfer will report the real error.
  }
  const pendingAfter = pendingDestinations(latestTransfers(get), direction, dir, profileId);
  return new NameSet(direction === 'download', [...names, ...pendingBefore, ...pendingAfter]);
}

function planBatch<T extends TransferRequest>(
  set: StoreSet,
  get: StoreGet,
  requests: T[],
  profileId: string,
  /** Folder transfer being planned: once it is cancelled, stop listing and asking. */
  group?: { id: string; isCancelled: () => boolean }
): Promise<T[] | null> {
  return planTransferBatch(requests, {
    loadTaken: (direction, dir) =>
      group?.isCancelled()
        ? Promise.resolve(new NameSet(direction === 'download'))
        : loadTakenNames(get, direction, dir, profileId),
    ask: (prompt) => (group?.isCancelled() ? Promise.resolve(null) : askConflict(set, prompt, group?.id, profileId)),
  });
}

const NO_FOLDER = { unfinished: 0, completed: 0 };

async function runTransfer(get: StoreGet, tx: TransferItem) {
  let outcome: Partial<TransferItem>;
  const onProgress = (p: BackendTransferProgress) => {
    if (pendingCancels.has(tx.id)) {
      storageApi.cancelTransfer(tx.id).catch(() => {});
    }
    updateLiveTransfer(tx.id, (t) => applyProgress(t, p));
    if (pendingPauses.delete(tx.id)) get().pauseTransfer(tx.id);
  };

  try {
    if (tx.direction === 'upload') {
      await storageApi.uploadFile(tx.profileId ?? undefined, tx.id, tx.localPath, tx.remotePath, onProgress);
    } else {
      await storageApi.downloadFile(tx.profileId ?? undefined, tx.id, tx.remotePath, tx.localPath, onProgress);
    }
    // The file made it: show it as completed even if a late cancellation was requested.
    outcome = { status: 'completed' };
  } catch (err: any) {
    if (isCancelledError(err) || pendingCancels.has(tx.id)) {
      outcome = { status: 'cancelled' };
    } else {
      logger.error(`${tx.direction === 'upload' ? 'Upload' : 'Download'} failed:`, err);
      const errorMsg = errorMessage(err, i18n.t('failed', { ns: 'transfers' }));
      outcome = { status: 'failed', error: errorMsg, errorDetail: toStoredError(err, 'Transfer') };
    }
  }
  pendingCancels.delete(tx.id);
  pendingPauses.delete(tx.id);
  updateLiveTransfer(tx.id, (t) => ({ ...t, ...outcome, speedBps: 0, reconnecting: false, inFlight: false }));
  get().processTransferQueue();
  // Nothing left to group the last updates with: show the final state at once.
  if (live.isIdle) publishTransfers();

  // Runs for every outcome, so a folder whose last file failed still shows its other files.
  const settled = live.get(tx.id);
  if (!settled) return;
  const folder = settled.groupId === undefined ? NO_FOLDER : live.folderCounts(settled.groupId);
  if (!shouldRefreshAfterSettle(settled, folder)) return;
  refreshListingSoon(get, tx.direction, tx.profileId);
}

const LISTING_REFRESH_INTERVAL_MS = 2000;
const listingRefreshes = new Map<string, { timer: ReturnType<typeof setTimeout> | null; lastAt: number }>();

/**
 * Refreshes the listing showing a transfer destination: at once after a pause or when nothing runs
 * any more, otherwise at most every `LISTING_REFRESH_INTERVAL_MS`. Listing the folder again after
 * each of a thousand files takes far longer than sending them.
 */
function refreshListingSoon(
  get: StoreGet,
  direction: TransferItem['direction'],
  profileId: string | null | undefined
) {
  const key = `${direction}:${profileId ?? ''}`;
  const state = listingRefreshes.get(key) ?? { timer: null, lastAt: -Infinity };
  listingRefreshes.set(key, state);
  const run = async () => {
    if (state.timer !== null) clearTimeout(state.timer);
    state.timer = null;
    state.lastAt = performance.now();
    await refreshListingFor(get, direction, profileId);
    state.lastAt = performance.now();
  };
  const wait = state.lastAt + LISTING_REFRESH_INTERVAL_MS - performance.now();
  if (wait <= 0 || live.isIdle) void run();
  else state.timer ??= setTimeout(run, wait);
}

/** Refreshes the listing showing a transfer destination, if it is still on screen. */
async function refreshListingFor(
  get: StoreGet,
  direction: TransferItem['direction'],
  profileId: string | null | undefined
) {
  const state = get();
  try {
    const target = listingToRefresh(direction, profileId, state);
    if (target === 'remote') await state.refreshRemote();
    else if (target === 'local') await state.refreshLocal();
  } catch (err) {
    logger.error('Failed to refresh after transfer:', err);
  }
}

/**
 * Copies `entries` into `destDir` within the same storage. Names that already exist in
 * `destDir` get a " (copie)" suffix, so pasting into the source folder duplicates.
 * Every entry is attempted; failures are reported together at the end.
 */
async function copyEntriesInto(
  get: StoreGet,
  pane: Pane,
  entries: Pick<FileEntry, 'name' | 'path' | 'is_dir'>[],
  destDir: string,
  /** Pinned by the caller: the active connection may change during a long copy. */
  profileId: string | undefined,
): Promise<void> {
  // Only server-side copies are recorded: the history covers actions on remote storage.
  const record = (failures: HistoryFileFailure[], error?: unknown) => {
    if (pane !== 'remote' || entries.length === 0) return;
    recordOperation({
      kind: 'copy',
      profile: historyProfile(get, profileId),
      source: entries.length === 1 ? entries[0].path : parentPath(entries[0].path),
      destination: destDir,
      isFolder: entries.length > 1 || entries[0].is_dir,
      filesTotal: entries.length,
      failures,
      error,
    });
  };

  let listing: Pick<FileEntry, 'name'>[];
  try {
    listing =
      pane === 'remote'
        ? await storageApi.listDir(profileId, destDir)
        : (await storageApi.listLocalDir(destDir)).entries;
  } catch (err) {
    record([], err);
    throw err;
  }
  const taken = new Set(listing.map((f) => f.name));
  const errors: string[] = [];
  const failures: HistoryFileFailure[] = [];

  for (const entry of entries) {
    const name = taken.has(entry.name) ? buildCopyName(entry.name, entry.is_dir, taken) : entry.name;
    const dstPath = joinChildPath(destDir, name);
    if (!dstPath) {
      errors.push(`${entry.name}: ${i18n.t('copy.invalidName', { ns: 'explorer', name })}`);
      failures.push({
        source: entry.path,
        error: { type: 'InvalidPath', message: `Invalid name: ${name}`, code: 'fs.invalid_name', params: { name } },
      });
      continue;
    }
    taken.add(name);
    try {
      if (pane === 'remote') {
        await storageApi.copyItem(profileId, entry.path, dstPath, entry.is_dir);
      } else {
        await storageApi.copyLocalItem(entry.path, dstPath);
      }
    } catch (err: any) {
      const msg = errorMessage(err);
      errors.push(`${entry.name}: ${msg}`);
      failures.push({ source: entry.path, destination: dstPath, error: toStoredError(err) });
    }
  }

  record(failures);

  if (pane === 'local') await get().refreshLocal();
  else if (get().activeProfileId === profileId) await get().refreshRemote();

  if (errors.length > 0) {
    throw new Error(i18n.t('copy.failed', { ns: 'explorer', count: errors.length, errors: errors.join('; ') }));
  }
}

/** Answers awaited by the pending `changePrompts`. */
const changeResolvers = new Map<number, (confirmed: boolean) => void>();
let nextChangePromptId = 1;

/** Whether a copy inside a pane may go ahead, after asking when the connection requires it. */
async function confirmedCopy(
  get: StoreGet,
  pane: Pane,
  entries: Pick<FileEntry, 'name'>[],
  destination: string,
  profileId: string | undefined
): Promise<boolean> {
  if (pane !== 'remote' || entries.length === 0) return true;
  const change = { action: 'copy' as const, count: entries.length, name: entries[0].name, destination };
  return get().confirmRemoteChange(profileId, change);
}

/** Bumped by each history settings load or save, so a stale response is ignored. */
let historySettingsGeneration = 0;

/** Profile fields kept in history entries (never secrets). */
function historyProfile(get: StoreGet, profileId: string | null | undefined) {
  const profile = get().profiles.find((p) => p.id === profileId);
  return profile ? { id: profile.id, name: profile.name, type: profile.type } : profileId ? { id: profileId } : null;
}

const initialThemePreference = loadThemePreference();
const initialLanguagePreference = loadLanguagePreference();

function syncNativeWindowTheme(theme: ThemePreference): void {
  if (!isTauri()) return;
  getCurrentWindow()
    .setTheme(theme === 'system' ? null : theme)
    .catch((err) => logger.warn('Failed to update native window theme:', err));
}

export const useOrbitStore = create<OrbitState>((set, get) => ({
  theme: initialThemePreference,
  resolvedTheme: resolveTheme(initialThemePreference, getSystemPrefersDark()),
  setTheme: (theme) => {
    saveThemePreference(theme);
    const resolved = resolveTheme(theme, getSystemPrefersDark());
    applyThemeToDocument(resolved);
    syncNativeWindowTheme(theme);
    set({ theme, resolvedTheme: resolved });
  },
  syncSystemTheme: () => {
    const preference = get().theme;
    const resolved = resolveTheme(preference, getSystemPrefersDark());
    applyThemeToDocument(resolved);
    syncNativeWindowTheme(preference);
    if (resolved !== get().resolvedTheme) {
      set({ resolvedTheme: resolved });
    }
  },
  language: initialLanguagePreference,
  resolvedLanguage: resolveLanguage(initialLanguagePreference, getSystemLocales()),
  setLanguage: (language) => {
    saveLanguagePreference(language);
    const resolved = resolveLanguage(language, getSystemLocales());
    changeLanguage(resolved);
    set({ language, resolvedLanguage: resolved });
  },
  syncSystemLanguage: () => {
    const resolved = resolveLanguage(get().language, getSystemLocales());
    if (resolved !== get().resolvedLanguage) {
      changeLanguage(resolved);
      set({ resolvedLanguage: resolved });
    }
  },
  profiles: [],
  activeProfileId: '',
  isConnecting: false,
  connectionError: null,
  clearConnectionError: () => set({ connectionError: null }),
  isElevated: false,
  sudoCapability: 'none',
  remoteNavigationError: null,
  localNavigationError: null,
  clearNavigationError: (pane) => {
    if (pane === 'remote') set({ remoteNavigationError: null });
    else set({ localNavigationError: null });
  },

  loadPersistedProfiles: async () => {
    try {
      const persisted = await storageApi.loadProfiles();
      if (persisted && persisted.length > 0) {
        set({ profiles: persisted });
        const currentActive = get().activeProfileId;
        const exists = persisted.some((p) => p.id === currentActive);
        if (!currentActive || !exists) {
          await get().setActiveProfile(persisted[0].id);
        }
      } else {
        set({ profiles: [], activeProfileId: '', remoteFiles: [] });
      }
    } catch (err) {
      logger.warn('Failed to load persisted profiles:', err);
    }
  },

  setActiveProfile: async (id) => {
    const profile = get().profiles.find((p) => p.id === id);
    set({
      activeProfileId: id,
      currentPath: '/',
      // Drop the previous profile's listing so its paths cannot be acted on with the new session.
      remoteFiles: [],
      selectedRemotePath: null,
      selectedRemotePaths: [],
      connectionError: null,
      isElevated: false,
      sudoCapability: 'none',
      remoteNavigationError: null,
    });

    if (profile && isConnectableProfile(profile)) {
      await get().connectProfile(id);
    } else {
      const files = MOCK_REMOTE_FILES['/'] || [];
      set({ remoteFiles: files });
    }
  },

  addProfile: async (profile, secret, bastionSecret, proxySecret, copySecretsFrom, cryptSecrets) => {
    const writtenSecretIds: string[] = [];
    const writeOrCopySecret = async (
      targetId: string,
      explicitSecret: string | undefined,
      sourceId: string | undefined,
      kind: 'main' | 'bastion' | 'proxy' | 'crypt'
    ) => {
      if (explicitSecret) {
        await storageApi.saveSecret(targetId, explicitSecret);
        writtenSecretIds.push(targetId);
      } else if (sourceId) {
        const copied = await storageApi.copySecret(sourceId, targetId);
        if (!copied) {
          throw new Error(i18n.t(`profiles.missingSecret.${kind}`));
        }
        writtenSecretIds.push(targetId);
      }
    };

    try {
      await writeOrCopySecret(profile.id, secret, copySecretsFrom?.main, 'main');
      await writeOrCopySecret(`${profile.id}:bastion`, bastionSecret, copySecretsFrom?.bastion, 'bastion');
      await writeOrCopySecret(`${profile.id}:proxy`, proxySecret, copySecretsFrom?.proxy, 'proxy');
      if (cryptSecrets) {
        writtenSecretIds.push(`${profile.id}:crypt`, `${profile.id}:crypt-salt`);
        await storeCryptSecrets(profile.id, cryptSecrets);
      } else if (copySecretsFrom?.cryptProfileId) {
        const sourceId = copySecretsFrom.cryptProfileId;
        await writeOrCopySecret(`${profile.id}:crypt`, undefined, `${sourceId}:crypt`, 'crypt');
        // `password2` is optional: nothing to copy is not an error.
        writtenSecretIds.push(`${profile.id}:crypt-salt`);
        await storageApi.copySecret(`${sourceId}:crypt-salt`, `${profile.id}:crypt-salt`);
      }
      await storageApi.saveProfile(profile);
    } catch (err) {
      await Promise.allSettled(writtenSecretIds.map((id) => storageApi.deleteSecret(id)));
      logger.error('Failed to persist profile or secrets:', err);
      throw err;
    }

    set((state) => {
      const existingIdx = state.profiles.findIndex((p) => p.id === profile.id);
      const updated = existingIdx >= 0
        ? state.profiles.map((p) => (p.id === profile.id ? profile : p))
        : [...state.profiles, profile];
      return {
        profiles: updated,
        activeProfileId: profile.id,
        currentPath: '/',
      };
    });

    if (isConnectableProfile(profile)) {
      await get().connectProfile(profile.id, secret);
    }
  },

  importProfiles: async (newProfiles) => {
    try {
      await storageApi.importProfiles(newProfiles);
    } catch (err) {
      logger.error('Failed to persist imported profiles to connections.json:', err);
      throw err;
    }
    set((state) => {
      const existingMap = new Map(state.profiles.map((p) => [p.id, p]));
      for (const p of newProfiles) {
        existingMap.set(p.id, p);
      }
      const updated = Array.from(existingMap.values());
      return {
        profiles: updated,
      };
    });
    return newProfiles.length;
  },

  editingProfile: null,
  setEditingProfile: (profile) =>
    set({ editingProfile: profile && savedProfileDefinition(profile), duplicatingProfile: null, isNewConnectionModalOpen: profile !== null }),
  duplicatingProfile: null,
  setDuplicatingProfile: (profile) =>
    set({ duplicatingProfile: profile && savedProfileDefinition(profile), editingProfile: null, isNewConnectionModalOpen: profile !== null }),

  updateProfile: async (profile, secret, bastionSecret, proxySecret, cryptSecrets) => {
    // Compare with the definition the live session was opened with, before it is replaced.
    const previous = get().profiles.find((p) => p.id === profile.id);
    const staleSession = editInvalidatesSession(previous, profile, elevatedProfileIds);
    const wasConnected = previous?.status === 'connected';
    try {
      await storageApi.saveProfile(profile);
    } catch (err) {
      logger.error('Failed to update profile in connections.json:', err);
      throw err;
    }

    if (secret !== undefined) {
      if (secret === '') {
        await storageApi.deleteSecret(profile.id);
      } else {
        await storageApi.saveSecret(profile.id, secret);
      }
    }
    if (bastionSecret !== undefined) {
      if (bastionSecret === '' || !profile.bastion?.enabled) {
        await storageApi.deleteSecret(`${profile.id}:bastion`);
      } else {
        await storageApi.saveSecret(`${profile.id}:bastion`, bastionSecret);
      }
    }
    if (proxySecret !== undefined) {
      if (proxySecret === '' || !profile.proxy?.enabled) {
        await storageApi.deleteSecret(`${profile.id}:proxy`);
      } else {
        await storageApi.saveSecret(`${profile.id}:proxy`, proxySecret);
      }
    }

    if (cryptSecrets) await storeCryptSecrets(profile.id, cryptSecrets);

    // Close a session opened with the old definition *before* publishing the new one, so it can
    // never be used under the edited definition (even if the reload below fails).
    if (staleSession) {
      await get().disconnectProfile(profile.id);
    }
    // A kept session stays elevated, unless sudo is now part of the saved definition.
    if (staleSession || profile.useSudo) elevatedProfileIds.delete(profile.id);
    const keepsElevation = elevatedProfileIds.has(profile.id);

    const nextNamespace = storageNamespaceKey(profile);
    set((state) => ({
      profiles: state.profiles.map((p) => {
        if (p.id !== profile.id) return p;
        // The form works from a snapshot: a kept session keeps its live status.
        if (staleSession) return { ...profile, status: 'idle' };
        return { ...profile, status: p.status, ...(keepsElevation ? { useSudo: true } : {}) };
      }),
      ...(state.clipboard?.profileId === profile.id && state.clipboard.namespace !== nextNamespace
        ? { clipboard: null }
        : {}),
    }));

    // Shared profiles: reload the merged view so overridden fields reflect what was stored.
    if (profile.sharedSource) {
      await get().refreshProfiles();
    }

    // Reconnect only when needed: an edit that keeps the connection definition and secrets
    // (name, folder, favorite...) must not restart a live session and reset its view.
    const newSecret = Boolean(secret || bastionSecret || proxySecret || cryptSecrets?.password);
    const needsConnection = staleSession || newSecret || !wasConnected;
    if (needsConnection && get().activeProfileId === profile.id && isConnectableProfile(profile)) {
      await get().connectProfile(profile.id, secret);
    }
  },

  disconnectProfile: async (id: string) => {
    // Dismiss/cancel any conflict prompts currently open for this session
    if (
      conflictProfileId === id ||
      (conflictGroupId && get().transferGroups.find((g) => g.id === conflictGroupId)?.profileId === id)
    ) {
      get().resolveTransferConflict(null);
    }

    // Queued and paused transfers on this profile can no longer continue; running ones are
    // cancelled on the Rust side by the `disconnect` command.
    setTransfers(set, (state) => ({
      transfers: state.transfers.map((tx) =>
        tx.profileId === id && (tx.status === 'queued' || tx.status === 'paused')
          ? { ...tx, status: 'cancelled' as const }
          : tx
      ),
      transferGroups: state.transferGroups.map((g) =>
        g.profileId === id && (g.phase === 'scanning' || g.phase === 'ready')
          ? { ...g, phase: 'cancelled' as const, paused: false }
          : g
      ),
    }));
    try {
      await storageApi.disconnect(id);
    } catch (err) {
      logger.error('Failed to disconnect session:', err);
    }

    // A runtime sudo elevation ends with its session: the next connection must use the saved
    // definition, never start as root without a new elevation.
    const wasElevated = elevatedProfileIds.delete(id);
    set((state) => ({
      profiles: state.profiles.map((p) =>
        p.id === id ? { ...p, status: 'idle', ...(wasElevated ? { useSudo: false } : {}) } : p
      ),
      ...(state.activeProfileId === id
        ? {
          remoteFiles: [],
          selectedRemotePath: null,
          selectedRemotePaths: [],
          isElevated: false,
          sudoCapability: 'none' as const,
          remoteNavigationError: null,
        }
        : {}),
    }));
  },

  deleteProfile: async (id: string) => {
    try {
      await storageApi.deleteProfile(id);
      elevatedProfileIds.delete(id);
    } catch (err) {
      logger.error('Failed to delete profile from storage:', err);
      throw err;
    }

    const { profiles, activeProfileId } = get();
    const remaining = profiles.filter((p) => p.id !== id);
    const nextActive = activeProfileId === id ? (remaining[0]?.id || '') : activeProfileId;

    set({
      profiles: remaining,
      activeProfileId: nextActive,
    });

    if (nextActive) {
      await get().setActiveProfile(nextActive);
    } else {
      set({
        remoteFiles: [],
        currentPath: '/',
        selectedRemotePath: null,
        selectedRemotePaths: [],
        isElevated: false,
        sudoCapability: 'none',
        remoteNavigationError: null,
      });
    }
  },

  connectProfile: async (profileId, secret) => {
    const profile = get().profiles.find((p) => p.id === profileId);
    if (!profile) return;
    if (profile.orphan) {
      if (get().activeProfileId === profileId) set({ connectionError: i18n.t('profiles.orphanMessage') });
      return;
    }

    set({ isConnecting: true, connectionError: null });

    try {
      // Without an explicit secret, the backend reads it from the OS keyring itself.
      const secretVal = profile.authType === 'agent' ? undefined : secret || undefined;

      let sessionInfo;
      if (profile.type === 'k8s') {
        sessionInfo = await storageApi.connectK8s({
          profile_id: profile.id,
          kubeContext: profile.kubeContext,
          namespace: profile.namespace,
          kubeconfigPath: profile.kubeconfigPath,
          kubectlPath: profile.kubectlPath,
        });
      } else if (profile.type === 's3') {
        sessionInfo = await storageApi.connectS3({
          profile_id: profile.id,
          endpoint: profile.endpoint,
          bucket: profile.allBuckets ? '' : profile.bucket || '',
          allBuckets: Boolean(profile.allBuckets),
          region: profile.region,
          accessKey: profile.accessKey || '',
          secretKey: secretVal,
          rcloneCrypt: Boolean(profile.rcloneCrypt),
        });
      } else {
        const isAgentAuth = profile.authType === 'agent';
        const isKeyAuth = !isAgentAuth && (profile.authType === 'key' || Boolean(profile.keyPath));

        const connectParams: SftpConnectParams = {
          profile_id: profile.id,
          host: profile.host || '',
          port: profile.port || 22,
          username: profile.username || '',
          auth_type: profile.authType,
          agent_socket: profile.agentSocket,
          use_sudo: profile.useSudo,
          bastion: profile.bastion,
          proxy: profile.proxy,
        };
        if (isAgentAuth) {
          // Optional public key selecting the agent identity; no secret is involved.
          if (profile.keyPath) connectParams.key_path = profile.keyPath;
        } else if (isKeyAuth) {
          if (profile.keyPath) connectParams.key_path = profile.keyPath;
          if (secretVal) connectParams.passphrase = secretVal;
        } else if (secretVal) {
          connectParams.password = secretVal;
        }

        sessionInfo = await storageApi.connectSftp(connectParams);
      }

      // Update status to connected
      set((state) => ({
        profiles: state.profiles.map((p) =>
          p.id === profileId ? { ...p, status: 'connected' } : p
        ),
        isConnecting: false,
        ...(state.activeProfileId === profileId
          ? {
              isElevated: sessionInfo?.is_elevated ?? false,
              sudoCapability: sessionInfo?.sudo_capability ?? 'none',
              remoteNavigationError: null,
            }
          : {}),
      }));

      // Fetch root directory only if still the active profile
      if (get().activeProfileId === profileId) {
        await get().setCurrentPath('/');
      }
    } catch (err: any) {
      if (isCancelledError(err)) {
        // Disconnect or cancellation was requested: maintain or restore profile to idle and suppress error message
        set((state) => ({
          profiles: state.profiles.map((p) =>
            p.id === profileId ? { ...p, status: 'idle' } : p
          ),
          isConnecting: false,
          ...(state.activeProfileId === profileId ? { connectionError: null } : {}),
        }));
        return;
      }
      const errMsg = errorMessage(err);
      set((state) => ({
        profiles: state.profiles.map((p) =>
          p.id === profileId ? { ...p, status: 'error' } : p
        ),
        isConnecting: false,
        ...(state.activeProfileId === profileId ? { connectionError: errMsg } : {}),
      }));
    }
  },

  activePane: 'remote',
  setActivePane: (pane) => set({ activePane: pane }),

  currentPath: '/',
  remoteFiles: MOCK_REMOTE_FILES['/'] || [],
  isLoadingFiles: false,

  setCurrentPath: async (path) => {
    const { activeProfileId, profiles } = get();
    const profile = profiles.find((p) => p.id === activeProfileId);
    const reqGen = ++remoteNavGen;

    set({
      selectedRemotePath: null,
      selectedRemotePaths: [],
      isLoadingFiles: true,
      remoteNavigationError: null,
    });

    try {
      if (profile && isConnectableProfile(profile) && profile.status === 'connected') {
        const liveFiles = await storageApi.listDir(activeProfileId, path);
        if (remoteNavGen !== reqGen) return;
        set({
          currentPath: path,
          remoteFiles: liveFiles,
          isLoadingFiles: false,
          selectedRemotePath: liveFiles.length > 0 ? liveFiles[0].path : null,
          selectedRemotePaths: liveFiles.length > 0 ? [liveFiles[0].path] : [],
          remoteNavigationError: null,
        });
      } else {
        const mockList = MOCK_REMOTE_FILES[path] || [];
        if (remoteNavGen !== reqGen) return;
        set({
          currentPath: path,
          remoteFiles: mockList,
          isLoadingFiles: false,
          selectedRemotePath: mockList.length > 0 ? mockList[0].path : null,
          selectedRemotePaths: mockList.length > 0 ? [mockList[0].path] : [],
          remoteNavigationError: null,
        });
      }
    } catch (err: any) {
      if (remoteNavGen !== reqGen) return;
      logger.error('Error listing dir:', err);
      const isPerm = isPermissionDeniedError(err);
      const message = isPerm
        ? i18n.t('navigation.permissionDenied', { ns: 'explorer', path })
        : i18n.t('navigation.remoteFailed', { ns: 'explorer', path, error: errorMessage(err) });

      set({
        isLoadingFiles: false,
        remoteNavigationError: {
          pane: 'remote',
          path,
          message,
          isPermissionDenied: isPerm,
        },
      });
    }
  },

  refreshRemote: async () => {
    const { currentPath } = get();
    await get().setCurrentPath(currentPath);
  },

  openExternalTerminal: async (remotePath?: string) => {
    const { activeProfileId, profiles, currentPath } = get();
    const profile = profiles.find((p) => p.id === activeProfileId);
    if (profile?.type === 'k8s') {
      await get().openK8sTerminal(resolveTerminalTargetPath(remotePath, currentPath), { kind: 'shell' });
      return;
    }
    if (!canOpenTerminal(profile)) return;

    const initiatingProfileId = activeProfileId;
    const targetPath = resolveTerminalTargetPath(remotePath, currentPath);
    try {
      await storageApi.openInExternalTerminal(initiatingProfileId, targetPath);
    } catch (err: any) {
      if (get().activeProfileId !== initiatingProfileId) return;
      const errMsg = errorMessage(err);
      logger.error('Failed to open external terminal:', err);
      set({ connectionError: i18n.t('terminal.failed', { ns: 'explorer', error: errMsg }) });
    }
  },

  openK8sTerminal: async (remotePath, action) => {
    const { activeProfileId, profiles } = get();
    const profile = profiles.find((p) => p.id === activeProfileId);
    if (!isK8sPodOrBelow(profile, remotePath)) return;
    const initiatingProfileId = activeProfileId;
    try {
      await storageApi.k8sOpenTerminal(initiatingProfileId, remotePath, action);
    } catch (err: unknown) {
      if (get().activeProfileId !== initiatingProfileId) return;
      const errMsg = errorMessage(err);
      logger.error('Failed to open kubectl terminal:', err);
      set({ connectionError: i18n.t('terminal.failed', { ns: 'explorer', error: errMsg }) });
    }
  },

  elevateActiveSession: async (targetPath?: string) => {
    const { activeProfileId, profiles, remoteNavigationError, setCurrentPath } = get();
    const profile = profiles.find((p) => p.id === activeProfileId);
    if (!profile || profile.type !== 'sftp') return;

    const initiatingProfileId = activeProfileId;
    const destination = targetPath || (remoteNavigationError?.path ? remoteNavigationError.path : '/');

    set({ isConnecting: true, remoteNavigationError: null });

    try {
      // Secrets (target, bastion, proxy) are resolved from the OS keyring by the backend.
      const isAgentAuth = profile.authType === 'agent';
      const isKeyAuth = !isAgentAuth && (profile.authType === 'key' || Boolean(profile.keyPath));

      const elevateParams: SftpConnectParams = {
        profile_id: profile.id,
        host: profile.host || '',
        port: profile.port || 22,
        username: profile.username || '',
        auth_type: profile.authType,
        agent_socket: profile.agentSocket,
        use_sudo: true,
        bastion: profile.bastion,
        proxy: profile.proxy,
      };
      if (profile.keyPath && (isAgentAuth || isKeyAuth)) elevateParams.key_path = profile.keyPath;

      const sessionInfo = await storageApi.connectSftp(elevateParams);

      if (get().activeProfileId !== initiatingProfileId) return;

      if (!profile.useSudo) elevatedProfileIds.add(initiatingProfileId);
      set((state) => ({
        profiles: state.profiles.map((p) =>
          p.id === initiatingProfileId ? { ...p, status: 'connected', useSudo: true } : p
        ),
        isConnecting: false,
        isElevated: sessionInfo.is_elevated,
        sudoCapability: sessionInfo.sudo_capability,
        remoteNavigationError: null,
      }));

      await setCurrentPath(destination);
    } catch (err: any) {
      if (get().activeProfileId !== initiatingProfileId) return;
      const errMsg = errorMessage(err);
      // Retain existing connected status on profile rather than destroying the session
      set({
        isConnecting: false,
        connectionError: i18n.t('elevation.failed', { ns: 'explorer', error: errMsg }),
      });
    }
  },

  createRemoteFolder: async (folderName: string) => {
    const { activeProfileId, currentPath, refreshRemote } = get();
    if (!folderName.trim()) return;
    const cleanName = folderName.trim().replace(/^\/+/, '');
    const basePath = currentPath === '/' ? '' : currentPath.replace(/\/+$/, '');
    const newPath = `${basePath}/${cleanName}`;
    await storageApi.createDir(activeProfileId, newPath);
    await refreshRemote();
  },

  renameRemoteItem: async (oldPath: string, newName: string) => {
    const { activeProfileId, refreshRemote } = get();
    const cleanName = newName.trim().replace(/^\/+/, '');
    if (!cleanName) return;
    const lastSlash = oldPath.lastIndexOf('/');
    const parentDir = lastSlash > 0 ? oldPath.substring(0, lastSlash) : (lastSlash === 0 ? '' : '');
    const newPath = `${parentDir}/${cleanName}`;
    if (newPath === oldPath) return;
    const record = (error?: unknown) =>
      recordOperation({ kind: 'rename', profile: historyProfile(get, activeProfileId), source: oldPath, destination: newPath, error });
    try {
      await storageApi.renameFile(activeProfileId, oldPath, newPath);
    } catch (err) {
      record(err);
      throw err;
    }
    record();
    await refreshRemote();
  },

  deleteRemoteItem: async (path: string, isDir: boolean) => {
    const { activeProfileId, refreshRemote, selectedRemotePath } = get();
    const record = (error?: unknown) =>
      recordOperation({ kind: 'delete', profile: historyProfile(get, activeProfileId), source: path, isFolder: isDir, error });
    try {
      await storageApi.deleteFile(activeProfileId, path, isDir);
    } catch (err) {
      record(err);
      throw err;
    }
    record();
    if (selectedRemotePath === path) {
      set({ selectedRemotePath: null, selectedRemotePaths: [] });
    }
    await refreshRemote();
  },

  createRemoteFile: async (fileName: string) => {
    const { activeProfileId, currentPath, refreshRemote } = get();
    const newPath = buildNewFolderPath(currentPath || '/', fileName);
    if (!newPath) throw new Error(i18n.t('invalidFileName', { ns: 'explorer' }));
    await storageApi.createFile(activeProfileId, newPath);
    await refreshRemote();
  },

  getRemoteFiles: () => {
    const { remoteFiles, searchQuery } = get();
    if (!searchQuery.trim()) return remoteFiles;
    const lower = searchQuery.toLowerCase();
    return remoteFiles.filter((f) => f.name.toLowerCase().includes(lower));
  },

  selectedRemotePath: null,
  selectedRemotePaths: [],
  selectRemoteFile: (path, multi = false) => {
    const { selectedRemotePaths } = get();
    if (multi) {
      const exists = selectedRemotePaths.includes(path);
      const newPaths = exists
        ? selectedRemotePaths.filter((p) => p !== path)
        : [...selectedRemotePaths, path];
      set({
        selectedRemotePaths: newPaths,
        selectedRemotePath: newPaths[newPaths.length - 1] || null,
        activePane: 'remote',
      });
    } else {
      set({
        selectedRemotePaths: [path],
        selectedRemotePath: path,
        activePane: 'remote',
      });
    }
  },
  clearRemoteSelection: () => {
    set({ selectedRemotePaths: [], selectedRemotePath: null });
  },

  localPath: '',
  localFiles: [],
  isLoadingLocalFiles: false,
  setLocalPath: async (path: string) => {
    const reqGen = ++localNavGen;
    set({ isLoadingLocalFiles: true, localNavigationError: null });
    try {
      const res = await storageApi.listLocalDir(path);
      if (localNavGen !== reqGen) return;
      set({
        localPath: res.currentPath,
        localFiles: res.entries,
        selectedLocalPath: null,
        selectedLocalPaths: [],
        isLoadingLocalFiles: false,
        localNavigationError: null,
      });
    } catch (err: any) {
      if (localNavGen !== reqGen) return;
      logger.error('Failed to list local directory:', err);
      const isPerm = isPermissionDeniedError(err);
      const message = isPerm
        ? i18n.t('navigation.permissionDenied', { ns: 'explorer', path })
        : i18n.t('navigation.localFailed', { ns: 'explorer', path, error: errorMessage(err) });

      set({
        isLoadingLocalFiles: false,
        localNavigationError: {
          pane: 'local',
          path,
          message,
          isPermissionDenied: isPerm,
        },
      });
    }
  },
  getLocalFiles: () => {
    const { localFiles, searchQuery } = get();
    if (!searchQuery.trim()) return localFiles;
    const lower = searchQuery.toLowerCase();
    return localFiles.filter((f) => f.name.toLowerCase().includes(lower));
  },
  selectedLocalPath: null,
  selectedLocalPaths: [],
  selectLocalFile: (path, multi = false) => {
    const { selectedLocalPaths } = get();
    if (multi) {
      const exists = selectedLocalPaths.includes(path);
      const newPaths = exists
        ? selectedLocalPaths.filter((p) => p !== path)
        : [...selectedLocalPaths, path];
      set({
        selectedLocalPaths: newPaths,
        selectedLocalPath: newPaths.length > 0 ? newPaths[newPaths.length - 1] : null,
        activePane: 'local',
      });
    } else {
      set({
        selectedLocalPath: path,
        selectedLocalPaths: [path],
        activePane: 'local',
      });
    }
  },
  clearLocalSelection: () => {
    set({ selectedLocalPaths: [], selectedLocalPath: null });
  },
  refreshLocal: async () => {
    const { localPath, setLocalPath } = get();
    await setLocalPath(localPath || '');
  },
  createLocalFolder: async (folderName: string) => {
    const { localPath, refreshLocal } = get();
    const newDir = buildNewFolderPath(localPath, folderName);
    if (!newDir) return;
    await storageApi.createLocalDir(newDir);
    await refreshLocal();
  },
  renameLocalItem: async (oldPath: string, newName: string) => {
    const { refreshLocal } = get();
    const newPath = buildRenamePath(oldPath, newName);
    if (!newPath) return;
    await storageApi.renameLocalItem(oldPath, newPath);
    await refreshLocal();
  },
  deleteLocalItem: async (path: string) => {
    const { refreshLocal, selectedLocalPath } = get();
    await storageApi.deleteLocalItem(path);
    if (selectedLocalPath === path) {
      set({ selectedLocalPath: null, selectedLocalPaths: [] });
    }
    await refreshLocal();
  },
  createLocalFile: async (fileName: string) => {
    const { localPath, refreshLocal } = get();
    const newPath = buildNewFolderPath(localPath, fileName);
    if (!newPath) throw new Error(i18n.t('invalidFileName', { ns: 'explorer' }));
    await storageApi.createLocalFile(newPath);
    await refreshLocal();
  },

  clipboard: null,
  copyToClipboard: (pane, entries) => {
    if (entries.length === 0) return;
    const { activeProfileId, profiles } = get();
    const activeProfile = profiles.find((p) => p.id === activeProfileId);
    set({
      clipboard: {
        pane,
        profileId: pane === 'remote' ? activeProfileId ?? null : null,
        namespace: pane === 'remote' ? storageNamespaceKey(activeProfile) : null,
        entries: entries.map(({ name, path, is_dir }) => ({ name, path, is_dir })),
      },
    });
  },
  canPaste: (pane) => {
    const { clipboard, activeProfileId, profiles } = get();
    if (!clipboard || clipboard.pane !== pane) return false;
    if (pane === 'local') return true;
    if (clipboard.profileId !== (activeProfileId ?? null)) return false;
    const activeProfile = profiles.find((p) => p.id === activeProfileId);
    return clipboard.namespace === storageNamespaceKey(activeProfile);
  },
  pasteClipboard: async (pane, destDir) => {
    const { clipboard, canPaste, currentPath, localPath, activeProfileId } = get();
    if (!clipboard || !canPaste(pane)) return;
    const target = destDir ?? (pane === 'remote' ? currentPath || '/' : localPath);
    if (!(await confirmedCopy(get, pane, clipboard.entries, target, activeProfileId))) return;
    await copyEntriesInto(get, pane, clipboard.entries, target, activeProfileId);
  },
  duplicateItems: async (pane, entries) => {
    const { activeProfileId } = get();
    if (!(await confirmedCopy(get, pane, entries, parentPath(entries[0]?.path ?? '/'), activeProfileId))) return;
    // Group by parent so each entry is duplicated next to itself.
    const byParent = new Map<string, FileEntry[]>();
    for (const entry of entries) {
      const parent = parentPath(entry.path);
      byParent.set(parent, [...(byParent.get(parent) ?? []), entry]);
    }
    for (const [parent, group] of byParent) {
      await copyEntriesInto(get, pane, group, parent, activeProfileId);
    }
  },

  isDualPane: false,
  toggleDualPane: () => {
    const next = !get().isDualPane;
    set({ isDualPane: next });
    if (next && get().localFiles.length === 0) {
      get().refreshLocal();
    }
  },

  searchQuery: '',
  setSearchQuery: (query) => set({ searchQuery: query }),

  quickLookFile: null,
  setQuickLookFile: (file) => set({ quickLookFile: file }),
  toggleQuickLook: () => {
    const {
      quickLookFile,
      selectedRemotePath,
      getRemoteFiles,
      getLocalFiles,
      activePane,
      selectedLocalPath,
    } = get();

    if (quickLookFile) {
      set({ quickLookFile: null });
      return;
    }

    if (activePane === 'local') {
      const localFiles = getLocalFiles();
      const file =
        (selectedLocalPath ? localFiles.find((f) => f.path === selectedLocalPath) : null) ||
        (localFiles.length > 0 ? localFiles[0] : null);
      if (file) {
        set({ quickLookFile: file, selectedLocalPath: file.path });
      }
      return;
    }

    const remoteFiles = getRemoteFiles();
    const file =
      (selectedRemotePath ? remoteFiles.find((f) => f.path === selectedRemotePath) : null) ||
      (remoteFiles.length > 0 ? remoteFiles[0] : null);
    if (file) {
      set({ quickLookFile: file, selectedRemotePath: file.path });
    }
  },

  transfers: [],
  isTransferDrawerOpen: false,
  toggleTransferDrawer: () =>
    set((state) => ({ isTransferDrawerOpen: !state.isTransferDrawerOpen })),
  setTransferDrawerOpen: (open) => set({ isTransferDrawerOpen: open }),
  transferDrawerTab: 'transfers',
  setTransferDrawerTab: (tab) => set({ transferDrawerTab: tab }),
  toggleHistory: () =>
    set((state) =>
      state.isTransferDrawerOpen && state.transferDrawerTab === 'history'
        ? { isTransferDrawerOpen: false }
        : { isTransferDrawerOpen: true, transferDrawerTab: 'history' }
    ),

  pauseTransfer: (id) => {
    const tx = latestTransfers(get).find((t) => t.id === id);
    if (!tx || tx.status !== 'transferring') return;
    updateTransfer(set, id, { status: 'paused', speedBps: 0 });
    storageApi.pauseTransfer(id).catch((err) => {
      // Not if it was resumed, cancelled or finished meanwhile.
      const stillWanted = live.get(id)?.status === 'paused';
      updateTransfer(set, id, { status: 'transferring' }, ['paused']);
      // Either the file has just ended, as small ones often do, or the backend is about to start
      // it. Nothing went wrong, and the folder must stay paused.
      if (isBackendError(err) && err.code === 'transfer.not_found') {
        if (stillWanted) pendingPauses.add(id);
        return;
      }
      logger.error('Pause failed:', err);
      if (tx.groupId) {
        set((state) => ({
          transferGroups: state.transferGroups.map((g) =>
            g.id === tx.groupId ? { ...g, paused: false } : g
          ),
        }));
        get().processTransferQueue();
      }
    });
  },

  resumeTransfer: (id) => {
    pendingPauses.delete(id);
    const tx = latestTransfers(get).find((t) => t.id === id);
    if (!tx || tx.status !== 'paused') return;
    updateTransfer(set, id, { status: 'transferring' });
    storageApi.resumeTransfer(id).catch((err) => {
      logger.error('Resume failed:', err);
    });
  },

  cancelTransfer: (id) => {
    const tx = latestTransfers(get).find((t) => t.id === id);
    if (!tx || isFinishedStatus(tx.status)) return;
    const wasQueued = tx.status === 'queued';
    updateTransfer(set, id, { status: 'cancelled', speedBps: 0 });
    if (!wasQueued) {
      requestCancel(id);
    }
    get().processTransferQueue();
  },

  retryTransfer: (id) => {
    const tx = latestTransfers(get).find((t) => t.id === id);
    if (!tx || !canRetry(tx)) return;
    setTransfers(set, (state) => ({
      transfers: state.transfers.map((t) => (t.id === id ? prepareRetry(t) : t)),
      isTransferDrawerOpen: true,
      transferDrawerTab: 'transfers',
    }));
    get().processTransferQueue();
  },

  clearCompletedTransfers: () => {
    const removedFailed: string[] = [];
    setTransfers(set, (state) => {
      const settledGroups = new Set(
        state.transferGroups
          .filter((g) => isGroupSettled(g, state.transfers.filter((t) => t.groupId === g.id)))
          .map((g) => g.id)
      );
      const kept: TransferItem[] = [];
      for (const tx of state.transfers) {
        // Keep cancelled transfers whose backend call is still stopping: they hold their destination.
        const keep =
          (!isFinishedStatus(tx.status) || tx.inFlight) && !(tx.groupId && settledGroups.has(tx.groupId));
        if (keep) kept.push(tx);
        else if (tx.status === 'failed') removedFailed.push(tx.id);
      }
      return {
        transferGroups: state.transferGroups.filter((g) => !settledGroups.has(g.id)),
        transfers: kept,
      };
    });
    // A failed transfer that will not be retried no longer needs its partial data.
    for (const id of removedFailed) {
      storageApi.discardTransfer(id).catch(() => {});
    }
  },

  uploadFile: (localPath, remotePath, fileName) =>
    get().enqueueTransfers([{ direction: 'upload', localPath, remotePath, fileName }]),

  downloadFile: (remotePath, localPath, fileName) =>
    get().enqueueTransfers([{ direction: 'download', localPath, remotePath, fileName }]),

  enqueueTransfers: (requests, options) => {
    if (requests.length === 0) return Promise.resolve();
    // Pin the profile now: the user may switch profiles while a conflict prompt is open.
    const profileId = options?.profileId ?? get().activeProfileId;
    const checkConflicts = options?.checkConflicts ?? true;

    const uploads = requests.filter((r) => r.direction === 'upload');
    if (uploads.length > 0 && !options?.confirmed && get().profiles.find((p) => p.id === profileId)?.confirmChanges) {
      const change = {
        action: 'upload' as const,
        count: uploads.length,
        name: uploads[0].fileName,
        destination: parentPath(uploads[0].remotePath),
      };
      return get()
        .confirmRemoteChange(profileId, change)
        .then((ok) => (ok ? get().enqueueTransfers(requests, { ...options, profileId, confirmed: true }) : undefined));
    }

    const run = async () => {
      const profile = get().profiles.find((p) => p.id === profileId);
      if (!profile || profile.status !== 'connected') return;

      // Names valid on the server can be invalid locally (`12:00.log` on Windows): rewrite them
      // before planning so the conflict check sees the real destination.
      const safeRequests = requests.map(withSafeLocalDestination);
      const planned = checkConflicts ? await planBatch(set, get, safeRequests, profileId) : safeRequests;
      if (!planned) return;

      if (get().profiles.find((p) => p.id === profileId)?.status !== 'connected') return;
      enqueueTransferBatch(set, get, planned, profileId);
    };
    batchChain = batchChain.then(run).catch((err) => logger.error('Failed to enqueue transfers:', err));
    return batchChain;
  },

  transferGroups: [],

  enqueueFolder: ({ direction, sourcePath, destDir, name, profileId: pinnedProfileId, confirmed }) => {
    const profileId = pinnedProfileId ?? get().activeProfileId;
    const profile = get().profiles.find((p) => p.id === profileId);
    if (direction === 'upload' && !confirmed && profile?.confirmChanges) {
      return get()
        .confirmRemoteChange(profileId, { action: 'upload', count: 1, name, destination: destDir })
        .then((ok) =>
          ok ? get().enqueueFolder({ direction, sourcePath, destDir, name, profileId, confirmed: true }) : undefined
        );
    }
    const groupId = generateTransferId();
    const remoteDest = direction === 'upload';
    const destRoot = folderDestination(direction, destDir, name);

    set((state) => ({
      transferGroups: [
        {
          id: groupId,
          name,
          direction,
          profileId,
          serverName: profile?.name || 'SFTP Server',
          serverType: profile?.type || 'sftp',
          sourcePath,
          destPath: destRoot ?? undefined,
          ...(destRoot === null
            ? { phase: 'failed' as const, error: i18n.t('group.invalidName', { ns: 'transfers', name }) }
            : { phase: 'scanning' as const }),
        },
        ...state.transferGroups,
      ],
      isTransferDrawerOpen: true,
      transferDrawerTab: 'transfers',
    }));
    if (destRoot === null) return Promise.resolve();

    const setPhase = (phase: TransferGroup['phase'], error?: string, errorDetail?: TransferGroup['errorDetail']) =>
      set((state) => ({
        transferGroups: state.transferGroups.map((g) => (g.id === groupId ? { ...g, phase, error, errorDetail } : g)),
      }));
    const isCancelled = () => get().transferGroups.find((g) => g.id === groupId)?.phase !== 'scanning';

    const run = async () => {
      try {
        // Cancelled or disconnected while waiting behind earlier batches: skip the (possibly large) walk.
        if (isCancelled()) return;
        if (get().profiles.find((p) => p.id === profileId)?.status !== 'connected') {
          // Settle the group, otherwise it would stay `scanning` (and its history entry running).
          setPhase('cancelled');
          return;
        }
        const entries =
          direction === 'upload'
            ? (await storageApi.walkLocal(sourcePath)).entries
            : await storageApi.walkRemote(profileId, sourcePath);
        if (isCancelled()) return;

        const collisions = findFileDirCollisions(direction, entries, destRoot);
        if (collisions.length > 0) {
          const others = collisions.length - 1;
          setPhase(
            'failed',
            others > 0
              ? i18n.t('group.fileDirCollisionMore', { ns: 'transfers', name: collisions[0], count: others })
              : i18n.t('group.fileDirCollision', { ns: 'transfers', name: collisions[0] })
          );
          return;
        }

        const plan = planFolderTransfer(direction, sourcePath, destRoot, entries, groupId);

        const destName = remoteDest ? name : localDestinationName(direction, destDir, name);
        const destExists = (await loadTakenNames(get, direction, destDir, profileId)).has(destName);
        const planned = needsConflictPlanning(direction, destExists)
          ? await planBatch(set, get, plan.requests, profileId, { id: groupId, isCancelled })
          : plan.requests;
        if (!planned || isCancelled()) {
          setPhase('cancelled');
          return;
        }

        for (const dir of plan.dirsToCreate) {
          if (isCancelled()) return;
          if (remoteDest) await storageApi.ensureRemoteDir(profileId, dir);
          else await storageApi.createLocalDir(dir);
        }
        // Switch to `ready` and publish every file in one update, unless cancelled meanwhile.
        const items = buildTransferItems(get, planned, profileId);
        let published = false;
        setTransfers(set, (state) => {
          if (state.transferGroups.find((g) => g.id === groupId)?.phase !== 'scanning') return {};
          published = true;
          return {
            transferGroups: state.transferGroups.map((g) => (g.id === groupId ? { ...g, phase: 'ready' } : g)),
            transfers: [...items, ...state.transfers],
            isTransferDrawerOpen: true,
            transferDrawerTab: 'transfers',
          };
        });
        if (!published) return;
        get().processTransferQueue();
        if (planned.length === 0) {
          // Nothing to transfer (empty tree or everything skipped): refresh to show created folders.
          await refreshListingFor(get, direction, profileId);
        }
      } catch (err: any) {
        logger.error('Folder transfer failed:', err);
        if (!isCancelled()) {
          setPhase('failed', errorMessage(err, i18n.t('group.failed', { ns: 'transfers' })), toStoredError(err, 'Transfer'));
        }
      }
    };
    batchChain = batchChain.then(run).catch((err) => logger.error('Failed to enqueue folder:', err));
    return batchChain;
  },

  pauseTransferGroup: (groupId) => {
    set((state) => ({
      transferGroups: state.transferGroups.map((g) =>
        g.id === groupId ? { ...g, paused: true } : g
      ),
    }));
    for (const tx of latestTransfers(get)) {
      if (tx.groupId === groupId && tx.status === 'transferring') {
        get().pauseTransfer(tx.id);
      }
    }
  },

  resumeTransferGroup: (groupId) => {
    set((state) => ({
      transferGroups: state.transferGroups.map((g) =>
        g.id === groupId ? { ...g, paused: false } : g
      ),
    }));
    // Paused transfers kept their slots: all of them can go on, even if the limit was lowered.
    for (const tx of latestTransfers(get)) {
      if (tx.groupId === groupId) get().resumeTransfer(tx.id);
    }
    get().processTransferQueue();
  },

  cancelTransferGroup: (groupId) => {
    const group = get().transferGroups.find((g) => g.id === groupId);
    if (!group) return;
    if (group.phase === 'scanning' || group.phase === 'ready') {
      set((state) => ({
        transferGroups: state.transferGroups.map((g) => (g.id === groupId ? { ...g, phase: 'cancelled', paused: false } : g)),
      }));
    }
    // Close the folder's pending conflict prompt: its answer no longer matters.
    if (conflictGroupId === groupId) get().resolveTransferConflict(null);
    // One update for the whole folder: it can hold thousands of files.
    const running = latestTransfers(get).filter(
      (tx) => tx.groupId === groupId && (tx.status === 'transferring' || tx.status === 'paused')
    );
    setTransfers(set, (state) => ({
      transfers: state.transfers.map((tx) =>
        tx.groupId === groupId && !isFinishedStatus(tx.status) ? { ...tx, status: 'cancelled', speedBps: 0 } : tx
      ),
    }));
    for (const tx of running) requestCancel(tx.id);
    get().processTransferQueue();
  },

  retryTransferGroup: (groupId) => {
    const group = get().transferGroups.find((g) => g.id === groupId);
    if (!group || group.phase !== 'ready') return;
    setTransfers(set, (state) => ({
      transferGroups: state.transferGroups.map((g) => (g.id === groupId ? { ...g, paused: false } : g)),
      transfers: state.transfers.map((t) => (t.groupId === groupId && canRetry(t) ? prepareRetry(t) : t)),
      isTransferDrawerOpen: true,
      transferDrawerTab: 'transfers',
    }));
    get().processTransferQueue();
  },

  changePrompts: [],
  confirmRemoteChange: (profileId, change) => {
    if (!profileId || !get().profiles.find((p) => p.id === profileId)?.confirmChanges) return Promise.resolve(true);
    const id = nextChangePromptId++;
    return new Promise((resolve) => {
      changeResolvers.set(id, resolve);
      set((state) => ({ changePrompts: [...state.changePrompts, { id, profileId, ...change }] }));
    });
  },
  resolveChangePrompt: (id, confirmed) => {
    set((state) => ({ changePrompts: state.changePrompts.filter((p) => p.id !== id) }));
    changeResolvers.get(id)?.(confirmed);
    changeResolvers.delete(id);
  },

  transferConflict: null,
  resolveTransferConflict: (decision) => {
    const resolve = conflictResolver;
    conflictResolver = null;
    conflictGroupId = null;
    conflictProfileId = null;
    set({ transferConflict: null });
    resolve?.(decision);
  },

  transferLimit: loadTransferLimit(),
  setTransferLimit: (value) => {
    const limit = parseTransferLimit(String(value));
    saveTransferLimit(limit);
    set({ transferLimit: limit });
    get().processTransferQueue();
  },

  processTransferQueue: () => {
    const pausedGroupIds = new Set(
      get().transferGroups.filter((g) => g.paused).map((g) => g.id)
    );
    const kubernetes = new Set(get().profiles.filter((p) => p.type === 'k8s').map((p) => p.id));
    const started = live.start(get().transferLimit, pausedGroupIds, (profileId) =>
      kubernetes.has(profileId) ? KUBERNETES_TRANSFER_LIMIT : Infinity
    );
    if (started.length === 0) return;
    schedulePublish();
    for (const tx of started) void runTransfer(get, tx);
  },

  activeDrag: null,
  setActiveDrag: (drag) => set({ activeDrag: drag }),

  isNewConnectionModalOpen: false,
  setNewConnectionModalOpen: (open) =>
    set({ isNewConnectionModalOpen: open, editingProfile: null, duplicatingProfile: null, newConnectionFolder: undefined }),
  newConnectionFolder: undefined,
  openNewConnectionInFolder: (folder) =>
    set({ isNewConnectionModalOpen: true, editingProfile: null, duplicatingProfile: null, newConnectionFolder: folder }),

  isSharedSourcesModalOpen: false,
  setSharedSourcesModalOpen: (open) => set({ isSharedSourcesModalOpen: open }),
  settingsSection: null,
  openSettings: (section = 'general') => set({ settingsSection: section }),
  closeSettings: () => set({ settingsSection: null }),
  resetProfileOverride: async (id: string) => {
    await storageApi.resetProfileOverride(id);
    await get().refreshProfiles();
  },
  moveProfilesToFolder: async (ids, folder) => {
    const target = normalizeFolderName(folder);
    const wanted = new Set(ids);
    // Orphans cannot be saved anymore; profiles already in place need no write.
    const toMove = get()
      .profiles.filter((p) => wanted.has(p.id) && !p.orphan && normalizeFolderName(p.folder) !== target)
      .map((p) => p.id);
    if (toMove.length === 0) return;

    // A single backend write that changes only the folder: the move is all-or-nothing, never
    // overwrites fields saved meanwhile and skips profiles deleted meanwhile. It returns the
    // resulting folder state, so no reload is needed (a reload could drop live sessions).
    let updates: Awaited<ReturnType<typeof storageApi.setProfilesFolder>>;
    try {
      updates = await storageApi.setProfilesFolder(toMove, target);
    } catch (err) {
      // Local and shared profiles are stored in two files: the first write may have succeeded.
      // Reload so the sidebar shows what was actually stored (elevated sessions are kept).
      try {
        await get().refreshProfiles();
      } catch (reloadErr) {
        logger.error('Failed to reload profiles after a failed move:', reloadErr);
      }
      throw err;
    }
    const byId = new Map(updates.map((u) => [u.id, u]));
    set((state) => ({
      profiles: state.profiles.map((p) => {
        const update = byId.get(p.id);
        if (!update) return p;
        return {
          ...p,
          folder: update.folder ?? undefined,
          ...(update.overriddenFields ? { overriddenFields: update.overriddenFields } : {}),
        };
      }),
    }));

    // The backend skips profiles it cannot find (deleted meanwhile, or a shared source that
    // became unreadable). One that is still listed was not moved: report it.
    const notMoved = get().profiles.filter((p) => toMove.includes(p.id) && !byId.has(p.id));
    if (notMoved.length > 0) {
      throw new Error(i18n.t('profiles.notMoved', { names: notMoved.map((p) => p.name).join(', ') }));
    }
  },

  refreshProfiles: async () => {
    const persisted = await storageApi.loadProfiles();
    // Close sessions that no longer match their definition (removed, orphaned or redefined)
    // before exposing the new definitions, so no operation reaches a stale server.
    for (const id of sessionsToDrop(get().profiles, persisted, elevatedProfileIds)) {
      await get().disconnectProfile(id);
    }
    // The marker only tracks an elevation beyond the saved definition: drop it once the profile
    // is gone or its saved definition enables sudo itself.
    for (const id of elevatedProfileIds) {
      const saved = persisted.find((p) => p.id === id);
      if (!saved || saved.useSudo) elevatedProfileIds.delete(id);
    }
    const activeProfileRemoved = !persisted.some((p) => p.id === get().activeProfileId);
    // Discard directory reads started for the removed active profile.
    if (activeProfileRemoved) remoteNavGen++;
    // Keep live connection status of the sessions that are still valid.
    set((state) => ({
      profiles: persisted.map((p) => ({
        ...p,
        status: state.profiles.find((old) => old.id === p.id)?.status ?? 'idle',
        ...(elevatedProfileIds.has(p.id) ? { useSudo: true } : {}),
      })),
      // The active profile may have vanished from a removed source: fall back without connecting.
      ...(activeProfileRemoved
        ? {
          activeProfileId: persisted[0]?.id ?? '',
          remoteFiles: [],
          currentPath: '/',
          selectedRemotePath: null,
          selectedRemotePaths: [],
          isLoadingFiles: false,
          remoteNavigationError: null,
        }
        : {}),
    }));
  },
  isExportModalOpen: false,
  setExportModalOpen: (open) => set({ isExportModalOpen: open }),

  isImportModalOpen: false,
  setImportModalOpen: (open) => set({ isImportModalOpen: open }),

  isNewFolderModalOpen: false,
  setNewFolderModalOpen: (open) => set({ isNewFolderModalOpen: open }),

  // Updates
  availableUpdate: null,
  isCheckingUpdate: false,
  isUpdateModalOpen: false,
  updateCheckError: null,
  lastUpdateCheckTime: 0,
  updateSnooze: loadSnooze(),
  dismissedUpdateVersion: null,
  isInstallingUpdate: false,
  updateInstallPhase: { kind: 'idle' },
  setUpdateInstallPhase: (phase) =>
    set({
      updateInstallPhase: phase,
      isInstallingUpdate: phase.kind === 'downloading' || phase.kind === 'installing',
    }),

  localEdits: [],
  dismissedLocalEditConflicts: [],

  loadLocalEdits: async () => {
    try {
      set({ localEdits: await storageApi.localEditList() });
    } catch (err) {
      logger.error('Failed to load local edits:', err);
    }
  },

  openLocalEdit: async (remotePath: string) => {
    const { activeProfileId, localEdits } = get();
    if (!activeProfileId) return;
    // Reopening a file already being edited does not ask again.
    if (!localEdits.some((e) => e.profile_id === activeProfileId && e.remote_path === remotePath)) {
      const name = remotePath.split('/').pop() || remotePath;
      const change = { action: 'edit' as const, count: 1, name, destination: remotePath };
      // The same question is already waiting for an answer.
      if (get().changePrompts.some((p) => p.action === 'edit' && p.profileId === activeProfileId && p.destination === remotePath)) return;
      if (!(await get().confirmRemoteChange(activeProfileId, change))) return;
    }
    try {
      const info = await storageApi.localEditOpen(activeProfileId, remotePath);
      get().applyLocalEditStatus(info);
    } catch (err: any) {
      const msg = errorMessage(err);
      set({ connectionError: i18n.t('localEdit.failed', { ns: 'transfers', error: msg }) });
    }
  },

  historySettings: null,
  historyRevision: 0,
  loadHistorySettings: async () => {
    const generation = ++historySettingsGeneration;
    try {
      const settings = await storageApi.historyGetSettings();
      // A save (or a newer load) started meanwhile: its result is the current one.
      if (generation !== historySettingsGeneration) return;
      setHistoryRecording(settings.enabled === true);
      set({ historySettings: settings });
    } catch (err) {
      // Without settings the consent prompt stays hidden and nothing is recorded.
      logger.warn('Failed to load history settings:', err);
    }
  },
  saveHistorySettings: async (settings, clearExisting = false) => {
    const generation = ++historySettingsGeneration;
    let saved: HistorySettings;
    try {
      saved = await storageApi.historySetSettings(settings, clearExisting);
    } catch (err) {
      // The backend may have applied the settings before failing: resync with what it uses.
      await get().loadHistorySettings();
      set((state) => ({ historyRevision: state.historyRevision + 1 }));
      throw err;
    }
    if (generation !== historySettingsGeneration) return;
    setHistoryRecording(saved.enabled === true);
    set((state) => ({ historySettings: saved, historyRevision: state.historyRevision + 1 }));
  },
  clearHistory: async () => {
    await storageApi.historyClear();
    set((state) => ({ historyRevision: state.historyRevision + 1 }));
  },

  resolveLocalEdit: async (id: string, action: LocalEditAction) => {
    set((state) => ({
      dismissedLocalEditConflicts: state.dismissedLocalEditConflicts.filter((d) => d !== id),
    }));
    try {
      await storageApi.localEditResolve(id, action);
    } catch (err: any) {
      const msg = errorMessage(err);
      set({ connectionError: i18n.t('localEdit.failed', { ns: 'transfers', error: msg }) });
    }
  },

  closeLocalEdit: async (id: string) => {
    try {
      await storageApi.localEditClose(id);
    } catch (err) {
      logger.error('Failed to close local edit:', err);
    }
    get().applyLocalEditClosed(id);
  },

  dismissLocalEditConflict: (id: string) => {
    set((state) => ({
      dismissedLocalEditConflicts: state.dismissedLocalEditConflicts.includes(id)
        ? state.dismissedLocalEditConflicts
        : [...state.dismissedLocalEditConflicts, id],
    }));
  },

  applyLocalEditStatus: (info: LocalEditInfo) => {
    const { localEdits, activeProfileId, currentPath } = get();
    const previous = localEdits.find((e) => e.id === info.id);
    const uploaded = previous?.status === 'uploading' && info.status === 'synced';
    const failed = info.status === 'error' && previous?.status !== 'error';
    if (uploaded || failed) {
      recordOperation({
        kind: 'local_edit_sync',
        profile: historyProfile(get, info.profile_id),
        source: info.remote_path,
        error: failed ? { type: 'Transfer', message: '', ...info.message } : undefined,
      });
    }
    set((state) => ({
      localEdits: upsertLocalEdit(state.localEdits, info),
      // A new conflict (e.g. another save while in conflict) prompts again.
      dismissedLocalEditConflicts:
        info.status === 'conflict' && previous?.status !== 'conflict'
          ? state.dismissedLocalEditConflicts.filter((d) => d !== info.id)
          : state.dismissedLocalEditConflicts,
    }));
    if (shouldRefreshAfterSync(previous, info, activeProfileId, currentPath)) {
      void get().refreshRemote();
    }
  },

  applyLocalEditClosed: (id: string) => {
    set((state) => ({
      localEdits: removeLocalEdit(state.localEdits, id),
      dismissedLocalEditConflicts: state.dismissedLocalEditConflicts.filter((d) => d !== id),
    }));
  },

  confirmCloseLocalEdits: async (profileId?: string) => {
    const edits = get().localEdits.filter((e) => profileId === undefined || e.profile_id === profileId);
    const counts = closeSessionsWarning(edits);
    if (!counts) return true;
    const opts = { ns: 'transfers' } as const;
    let warning = i18n.t('localEdit.closeConfirm.sessions', { ...opts, count: counts.sessions });
    if (counts.unsynced > 0) {
      warning += `\n\n${i18n.t('localEdit.closeConfirm.unsynced', { ...opts, count: counts.unsynced })}`;
    }
    if (!isTauri()) return window.confirm(warning);
    return await ask(warning, {
      title: i18n.t('localEdit.closeConfirm.title', opts),
      kind: 'warning',
      okLabel: i18n.t('localEdit.closeConfirm.ok', opts),
      cancelLabel: i18n.t('localEdit.closeConfirm.cancel', opts),
    });
  },

  checkForUpdates: async (notifyIfUpToDate = false) => {
    // 1. Prevent duplicate in-flight checks, and keep the install progress on screen
    if (get().isCheckingUpdate || get().isInstallingUpdate) return;

    // 2. Cache successful checks for 15 minutes unless manually requested
    const now = Date.now();
    const { availableUpdate, lastUpdateCheckTime } = get();
    if (!notifyIfUpToDate && availableUpdate && now - lastUpdateCheckTime < 15 * 60 * 1000) {
      if (shouldAutoPromptUpdate(get(), availableUpdate)) {
        set({ isUpdateModalOpen: true });
      }
      return;
    }

    set({ isCheckingUpdate: true, updateCheckError: null });
    try {
      const result = await storageApi.checkAppUpdate();
      set({ availableUpdate: result, isCheckingUpdate: false, lastUpdateCheckTime: Date.now() });
      // A manual check always shows its result; automatic ones honor snooze and dismissal.
      if (notifyIfUpToDate || shouldAutoPromptUpdate(get(), result)) {
        set({ isUpdateModalOpen: true });
      }
    } catch (err: any) {
      logger.warn('Update check failed:', err);
      const msg = errorMessage(err, i18n.t('errors.checkFailed', { ns: 'updates' }));
      set({ isCheckingUpdate: false, updateCheckError: msg });
      if (notifyIfUpToDate) {
        set({ isUpdateModalOpen: true });
      }
    }
  },

  setUpdateModalOpen: (open) => set({ isUpdateModalOpen: open }),
  dismissUpdate: () => {
    const { availableUpdate } = get();
    set({
      isUpdateModalOpen: false,
      dismissedUpdateVersion: availableUpdate?.has_update
        ? normalizeVersion(availableUpdate.latest_version)
        : get().dismissedUpdateVersion,
    });
  },

  snoozeUpdate: (duration) => {
    const { availableUpdate } = get();
    if (!availableUpdate?.has_update) {
      set({ isUpdateModalOpen: false });
      return;
    }
    const snooze = createSnooze(availableUpdate.latest_version, duration, Date.now());
    saveSnooze(snooze);
    // An explicit choice replaces any earlier session dismissal, so a timed reminder can expire.
    set({ updateSnooze: snooze, dismissedUpdateVersion: null, isUpdateModalOpen: false });
  },

  clearUpdateSnooze: () => {
    clearSnooze();
    set({ updateSnooze: null, dismissedUpdateVersion: null });
  },
}));

/**
 * Subscribes a component to these fields only. Prefer it to `useOrbitStore()`, which redraws the
 * component on every change of the store, i.e. continuously while files are transferred.
 */
export function useOrbitFields<K extends keyof OrbitState>(...keys: K[]): Pick<OrbitState, K> {
  return useOrbitStore(
    useShallow((state) => Object.fromEntries(keys.map((key) => [key, state[key]])) as Pick<OrbitState, K>)
  );
}

// Every change of the transfers may settle an action of the history.
useOrbitStore.subscribe((state, prev) => {
  if (state.transfers !== prev.transfers || state.transferGroups !== prev.transferGroups) {
    trackTransfers(state.transfers, state.transferGroups);
  }
});

setHistoryRecordedListener(() =>
  useOrbitStore.setState((state) => ({ historyRevision: state.historyRevision + 1 }))
);
