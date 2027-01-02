import type { BackendMessage } from '../lib/backendError';
export type StorageType = 's3' | 'sftp' | 'k8s';

export type ProxyType = 'socks5' | 'http';

/** SSH authentication method; 'agent' delegates signing to ssh-agent / 1Password / Secretive. */
export type SshAuthType = 'password' | 'key' | 'agent';

export interface ProxyConfig {
  enabled: boolean;
  proxyType?: ProxyType;
  host?: string;
  port?: number;
  username?: string;
  password?: string;
}

export interface BastionConfig {
  enabled: boolean;
  profileId?: string;
  host?: string;
  port?: number;
  username?: string;
  authType?: SshAuthType;
  /** Private key, or with 'agent' an optional public key selecting the agent identity. */
  keyPath?: string;
  agentSocket?: string;
  password?: string;
  passphrase?: string;
}

export interface ConnectionProfile {
  id: string;
  name: string;
  type: StorageType;
  endpoint?: string;
  bucket?: string;
  /** S3 only: browse every bucket the credentials can list instead of `bucket`. */
  allBuckets?: boolean;
  /** S3 only: the bucket holds an rclone `crypt` remote, browsed decrypted and read-only. */
  rcloneCrypt?: boolean;
  region?: string;
  accessKey?: string;
  host?: string;
  port?: number;
  username?: string;
  authType?: SshAuthType;
  /** Private key, or with 'agent' an optional public key selecting the agent identity. */
  keyPath?: string;
  /** Agent socket / named pipe override; auto-detected when absent. */
  agentSocket?: string;
  status: 'connected' | 'idle' | 'error';
  isFavorite: boolean;
  useSudo?: boolean;
  bastion?: BastionConfig;
  proxy?: ProxyConfig;
  /** Kubernetes only: kubeconfig context; absent = its current context. */
  kubeContext?: string;
  /** Kubernetes only: namespace to browse; absent = list every namespace. */
  namespace?: string;
  /** Kubernetes only: kubeconfig file; absent = kubectl's default. */
  kubeconfigPath?: string;
  /** Kubernetes only: kubectl binary; absent = looked up in the PATH. */
  kubectlPath?: string;
  /** Sidebar folder (flat); absent = top level. See `lib/profileFolders.ts`. */
  folder?: string;
  /** Short text shown next to the connection, e.g. "prod". See `lib/profileLabel.ts`. */
  label?: string;
  /** One of `LABEL_COLORS`; anything else (newer or hand-written file) is shown in gray. */
  labelColor?: string;
  /** Ask before sending, copying or editing files on this connection. */
  confirmChanges?: boolean;
  /** Set by the backend: shared file this profile comes from (absent for local profiles). */
  sharedSource?: string;
  /** Set by the backend: fields of a shared profile customised locally. */
  overriddenFields?: string[];
  /** Set by the backend: local override whose shared profile no longer exists. Unusable. */
  orphan?: boolean;
}

/** Change waiting for the user's approval, on a connection with `confirmChanges`. */
export interface ChangePrompt {
  id: number;
  profileId: string;
  action: 'upload' | 'copy' | 'edit';
  count: number;
  /** Name of the first (or only) item. */
  name: string;
  /** Remote folder, or the remote file for 'edit'. */
  destination: string;
}

export interface SharedSourceStatus {
  path: string;
  profileCount: number;
  error: BackendMessage | null;
}

export interface SharedSourcesStatus {
  sources: SharedSourceStatus[];
  warnings: BackendMessage[];
}

export interface SshConfigImportResult {
  profiles: ConnectionProfile[];
  warnings: BackendMessage[];
}

export interface FileEntry {
  name: string;
  path: string;
  is_dir: boolean;
  is_symlink?: boolean;
  size: number;
  modified_at: string;
  permissions?: string;
  owner?: string;
  group?: string;
  etag?: string;
}

/** Recursive size of a directory (see `DirSize` in `models.rs`). */
export interface DirSize {
  total_bytes: number;
  file_count: number;
  dir_count: number;
  /** Subdirectories that could not be read; the totals are then a lower bound. */
  skipped_entries: number;
}

/** State of a remote file being edited with a local editor (see `local_edit.rs`). */
export type LocalEditStatus = 'synced' | 'uploading' | 'conflict' | 'error';

/** User decision for a local edit in conflict or in error. */
export type LocalEditAction = 'overwrite' | 'reload' | 'retry';

export interface LocalEditMessage {
  /** Raw technical text, shown when there is no code or no translation. */
  message: string;
  /** Translation key under the `errors` namespace, e.g. 'local_edit.remote_modified'. */
  code?: string;
  params?: Record<string, string>;
}

export interface LocalEditInfo {
  id: string;
  profile_id: string;
  remote_path: string;
  file_name: string;
  status: LocalEditStatus;
  /** Status note, translated like a backend error (`errorMessage`): code under `errors`, raw text as fallback. */
  message: LocalEditMessage | null;
  /** RFC 3339 timestamp of the last successful upload. */
  last_synced_at: string | null;
}

export interface TransferItem {
  id: string;
  /** Profile the transfer was started on (frozen when enqueued). */
  profileId?: string | null;
  serverName?: string;
  serverType?: StorageType;
  fileName: string;
  remotePath: string;
  localPath: string;
  direction: 'upload' | 'download';
  bytesTransferred: number;
  totalBytes: number;
  speedBps: number;
  status: 'queued' | 'transferring' | 'paused' | 'completed' | 'failed' | 'cancelled';
  /**
   * True while the backend call is running. It can outlive a `cancelled` status: the Rust
   * side still has to stop and clean up, so the destination stays reserved until then.
   */
  inFlight?: boolean;
  /** True while the backend waits for the connection to come back before retrying. */
  reconnecting?: boolean;
  /** Folder transfer this file belongs to, if any. */
  groupId?: string;
  error?: string;
  /** Raw backend error behind `error`, kept for the action history. */
  errorDetail?: StoredError;
}

export interface ConnectionTestResult {
  success: boolean;
  message: string;
  logs: import('../lib/connectionLog').ConnectionLogLine[];
  /** Structured failure from the backend (see `src/lib/backendError.ts`). */
  error?: import('../lib/backendError').BackendError;
}

export interface HostKeyPromptRequest {
  request_id: string;
  host: string;
  port: number;
  key_type: string;
  fingerprint: string;
  is_new: boolean;
  changed_line?: number | null;
}

export type HostKeyDecision = 'accept_and_remember' | 'accept_once' | 'reject';

export interface UpdateCheckResult {
  current_version: string;
  latest_version: string;
  has_update: boolean;
  release_name: string;
  release_notes: string;
  published_at: string | null;
  release_url: string;
  download_url: string | null;
  asset_name: string | null;
}

export type SudoCapability = 'none' | 'passwordless' | 'password_required';

export interface SftpSessionInfo {
  profile_id: string;
  is_elevated: boolean;
  sudo_capability: SudoCapability;
}

export interface S3ConnectParams {
  profile_id: string;
  endpoint?: string;
  bucket: string;
  allBuckets?: boolean;
  region?: string;
  accessKey: string;
  secretKey?: string;
  forcePathStyle?: boolean;
  rcloneCrypt?: boolean;
  /** rclone's `password` and `password2`; read from the OS keyring when absent. */
  cryptPassword?: string;
  cryptSalt?: string;
}

export interface K8sConnectParams {
  profile_id: string;
  kubeContext?: string;
  namespace?: string;
  kubeconfigPath?: string;
  kubectlPath?: string;
}

/** What `k8s_open_terminal` runs in the external terminal (see `k8s/terminal.rs`). */
export type K8sTerminalAction =
  | { kind: 'shell' }
  | { kind: 'logs' }
  | { kind: 'portForward'; localPort: number; remotePort: number };

export interface NavigationError {
  pane: 'remote' | 'local';
  path: string;
  message: string;
  isPermissionDenied: boolean;
}


/** Entry of a recursive walk; `relative_path` is `/`-separated and relative to the walked root. */
export interface WalkEntry {
  relative_path: string;
  is_dir: boolean;
  size: number;
}

/** A folder transfer: one row in the drawer, backed by one TransferItem per file. */
export interface TransferGroup {
  id: string;
  name: string;
  direction: 'upload' | 'download';
  profileId: string;
  serverName?: string;
  serverType?: StorageType;
  /** scanning: walking the source tree; ready: files enqueued; failed/cancelled before enqueuing. */
  phase: 'scanning' | 'ready' | 'failed' | 'cancelled';
  error?: string;
  /** Raw backend error behind `error`, kept for the action history. */
  errorDetail?: StoredError;
  paused?: boolean;
  /** The folder itself on the source side. */
  sourcePath?: string;
  /** The folder created on the destination side. */
  destPath?: string;
}

/** Answer of the history consent prompt and the size of the history. */
/** Application-wide network settings (global proxy). The password stays in the keychain. */
export interface NetworkSettings {
  proxy: ProxyConfig;
  /** Update check and update download go through the proxy. */
  useForUpdates: boolean;
  /** Connections without a proxy of their own (SFTP, S3) go through the proxy. */
  useForConnections: boolean;
  /** Hosts reached directly: exact names, or `.example.com` / `*.example.com`. */
  bypass: string[];
}

export interface NetworkSettingsState {
  settings: NetworkSettings;
  hasPassword: boolean;
}

/** A known text editor found on this computer. */
export interface DetectedEditor {
  name: string;
  path: string;
}

export interface EditorSettingsState {
  /** Absolute path of the editor used by local edits, `null` for the system one. */
  path: string | null;
  /** The chosen editor is no longer installed at `path`. */
  missing: boolean;
  /** The saved choice could not be read: `path` is unknown. */
  unreadable: boolean;
  detected: DetectedEditor[];
}

/** Progress of an in-app update download. */
export type UpdateInstallEvent =
  | { event: 'Started'; data: { contentLength: number | null } }
  | { event: 'Progress'; data: { chunkLength: number } }
  | { event: 'Finished' };

/** State of the in-app update install, as shown by the update dialog. */
export type UpdateInstallPhase =
  | { kind: 'idle' }
  | { kind: 'downloading'; downloaded: number; total: number | null }
  | { kind: 'installing' }
  /** `version` is the release actually installed, which a later check may have superseded. */
  | { kind: 'ready'; version: string }
  | { kind: 'error'; message: string };

export interface HistorySettings {
  /** null until the user answers the consent prompt. */
  enabled: boolean | null;
  maxEntries: number;
}

export type HistoryActionKind = 'upload' | 'download' | 'delete' | 'rename' | 'copy' | 'chmod' | 'local_edit_sync';

export type HistoryActionStatus = 'running' | 'success' | 'partial' | 'failed' | 'cancelled' | 'interrupted';

/** A backend error as received (`{ type, message, code?, params? }`), translated when displayed. */
export interface StoredError {
  type: string;
  message: string;
  code?: string;
  params?: Record<string, string>;
}

export interface HistoryFileFailure {
  source: string;
  destination?: string;
  error: StoredError;
}

/** One user action and its outcome; a folder transfer is a single entry. */
export interface HistoryEntry {
  id: string;
  kind: HistoryActionKind;
  status: HistoryActionStatus;
  /** Unix time in milliseconds. */
  startedAt: number;
  finishedAt: number | null;
  profileId: string | null;
  profileName: string | null;
  storageType: string | null;
  source: string;
  destination: string | null;
  isFolder: boolean;
  filesTotal: number;
  filesOk: number;
  filesFailed: number;
  bytes: number;
  /** Failure of the action as a whole (e.g. the folder could not be listed). */
  error: StoredError | null;
  failures: HistoryFileFailure[];
  /** Failed files beyond the detailed ones. */
  failedOmitted: number;
}
