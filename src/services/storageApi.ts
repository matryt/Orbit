import { invoke, Channel } from '@tauri-apps/api/core';
import i18n from '../i18n';
import { errorMessage } from '../i18n/errors';
import { rawErrorMessage } from '../lib/backendError';
import { localLogLine } from '../lib/connectionLog';
import { BastionConfig, SshAuthType, ConnectionProfile, ConnectionTestResult, DirSize, EditorSettingsState, FileEntry, HistoryEntry, HistorySettings, HostKeyDecision, NetworkSettings, NetworkSettingsState, UpdateInstallEvent, HostKeyPromptRequest, K8sConnectParams, K8sTerminalAction, LocalEditAction, LocalEditInfo, ProxyConfig, S3ConnectParams, SftpSessionInfo, SharedSourcesStatus, SshConfigImportResult, UpdateCheckResult, WalkEntry } from '../types';
import { APP_VERSION } from '../version';
import { MOCK_REMOTE_FILES, MOCK_PREVIEWS } from '../data/mockData';

export interface SftpConnectParams {
  profile_id: string;
  host: string;
  port: number;
  username: string;
  auth_type?: SshAuthType;
  password?: string;
  key_path?: string;
  passphrase?: string;
  agent_socket?: string;
  use_sudo?: boolean;
  sudo_password?: string;
  bastion?: BastionConfig;
  proxy?: ProxyConfig;
  secret_profile_id?: string;
  bastion_secret_profile_id?: string;
  proxy_secret_profile_id?: string;
}

/** Folder state of a profile after `setProfilesFolder`. */
export interface FolderUpdate {
  id: string;
  folder: string | null;
  /** Shared profiles only: overridden fields once the folder override is updated. */
  overriddenFields: string[] | null;
}

export interface SystemIdentities {
  users: string[];
  groups: string[];
}

export interface BackendTransferProgress {
  transfer_id: string;
  bytes_transferred: number;
  total_bytes: number;
  speed_bps: number;
  status: string;
}

export const isTauri = () => {
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
};

export { isCancelledError, isPermissionDeniedError } from '../lib/backendError';

/** Replaces the raw message of a connection test with its translation. */
function withTranslatedMessage(
  res: ConnectionTestResult,
  successKey: 'connection:test.sftp_success' | 'connection:test.s3_success' | 'connection:test.k8s_success'
): ConnectionTestResult {
  if (res.success) return { ...res, message: i18n.t(successKey) };
  return res.error ? { ...res, message: errorMessage(res.error, res.message) } : res;
}

/** Connection test result for a command that failed before producing one. */
/** In-memory history used outside Tauri (browser dev mode). */
const mockHistory: { settings: HistorySettings; entries: HistoryEntry[] } = {
  settings: { enabled: null, maxEntries: 100 },
  entries: [],
};

/** Browser mock of the network settings. */
const mockNetwork: { settings: NetworkSettings; hasPassword: boolean } = {
  settings: { proxy: { enabled: false, proxyType: 'http' }, useForUpdates: true, useForConnections: false, bypass: [] },
  hasPassword: false,
};

const mockEditor: EditorSettingsState = {
  path: null,
  missing: false,
  unreadable: false,
  detected: [{ name: 'Visual Studio Code', path: '/Applications/Visual Studio Code.app' }],
};

/** Shown by the external terminal (macOS) when its command fails, before the window closes. */
function terminalExitHint(): string {
  return i18n.t('terminal.exitHint', { ns: 'explorer' });
}

function failedTest(err: unknown): ConnectionTestResult {
  return {
    success: false,
    message: errorMessage(err),
    logs: [localLogLine('error', 'unexpected_error', { detail: rawErrorMessage(err) })],
  };
}

export const storageApi = {
  async testSftp(params: SftpConnectParams): Promise<ConnectionTestResult> {
    if (!isTauri()) {
      await new Promise((r) => setTimeout(r, 600));
      if (!params.host) {
        return {
          success: false,
          message: i18n.t('connection:logs.validation.host_required'),
          logs: [localLogLine('error', 'validation.host_required')],
        };
      }
      const addr = `${params.host}:${params.port}`;
      return {
        success: true,
        message: i18n.t('connection:test.sftp_success'),
        logs: [
          localLogLine('info', 'sftp.start'),
          localLogLine('ok', 'tcp.connected', { addr }),
          localLogLine('ok', 'ssh.established', { addr }),
          localLogLine('ok', 'password.accepted'),
          localLogLine('ok', 'sftp.ready'),
        ],
      };
    }
    try {
      return withTranslatedMessage(
        await invoke<ConnectionTestResult>('test_sftp_connection', { config: params }),
        'connection:test.sftp_success'
      );
    } catch (err: unknown) {
      return failedTest(err);
    }
  },

  async connectSftp(params: SftpConnectParams): Promise<SftpSessionInfo> {
    if (!isTauri()) {
      console.log('[Mock] Connecting SFTP:', params);
      return {
        profile_id: params.profile_id,
        is_elevated: params.use_sudo ?? false,
        sudo_capability: 'passwordless',
      };
    }
    // Errors keep their structure (type / code) for isCancelledError and errorMessage.
    return await invoke<SftpSessionInfo>('connect_sftp', { config: params });
  },

  async testS3Connection(params: S3ConnectParams): Promise<ConnectionTestResult> {
    if (!isTauri()) {
      return {
        success: true,
        message: i18n.t('connection:test.s3_success'),
        logs: [
          localLogLine('info', 's3.target_bucket', { bucket: params.bucket }),
          params.endpoint
            ? localLogLine('info', 's3.custom_endpoint', { endpoint: params.endpoint })
            : localLogLine('info', 's3.default_endpoint'),
          localLogLine('info', 's3.region', { region: params.region || 'auto' }),
          localLogLine('ok', 's3.bucket_ok', { bucket: params.bucket }),
        ],
      };
    }
    try {
      return withTranslatedMessage(
        await invoke<ConnectionTestResult>('test_s3_connection', { config: params }),
        'connection:test.s3_success'
      );
    } catch (err: unknown) {
      return failedTest(err);
    }
  },

  async connectS3(params: S3ConnectParams): Promise<SftpSessionInfo> {
    if (!isTauri()) {
      console.log('[Mock] Connecting S3:', {
        profile_id: params.profile_id,
        bucket: params.bucket,
        endpoint: params.endpoint,
        region: params.region,
        hasAccessKey: Boolean(params.accessKey),
        hasSecretKey: Boolean(params.secretKey),
      });
      return {
        profile_id: params.profile_id,
        is_elevated: false,
        sudo_capability: 'none',
      };
    }
    // Errors keep their structure (type / code) for isCancelledError and errorMessage.
    return await invoke<SftpSessionInfo>('connect_s3', { config: params });
  },

  async testK8sConnection(params: K8sConnectParams): Promise<ConnectionTestResult> {
    if (!isTauri()) {
      return {
        success: true,
        message: i18n.t('connection:test.k8s_success'),
        logs: [
          localLogLine('info', 'k8s.kubectl_found', { path: '/usr/local/bin/kubectl' }),
          localLogLine('ok', 'k8s.namespaces_listed', { count: '3' }),
        ],
      };
    }
    try {
      return withTranslatedMessage(
        await invoke<ConnectionTestResult>('test_k8s_connection', { config: params }),
        'connection:test.k8s_success'
      );
    } catch (err: unknown) {
      return failedTest(err);
    }
  },

  async connectK8s(params: K8sConnectParams): Promise<SftpSessionInfo> {
    if (!isTauri()) {
      console.log('[Mock] Connecting Kubernetes:', params);
      return { profile_id: params.profile_id, is_elevated: false, sudo_capability: 'none' };
    }
    // Errors keep their structure (type / code) for isCancelledError and errorMessage.
    return await invoke<SftpSessionInfo>('connect_k8s', { config: params });
  },

  /** Opens a kubectl shell, log stream or port forward in an external terminal. */
  async k8sOpenTerminal(profileId: string, remotePath: string, action: K8sTerminalAction): Promise<void> {
    if (!isTauri()) {
      console.log('[Mock] k8sOpenTerminal', profileId, remotePath, action);
      return;
    }
    await invoke('k8s_open_terminal', { profileId, remotePath, action, exitHint: terminalExitHint() });
  },

  async getSessionInfo(profileId?: string): Promise<SftpSessionInfo | null> {
    if (!isTauri()) {
      return null;
    }
    try {
      return await invoke<SftpSessionInfo>('get_session_info', { profileId });
    } catch {
      return null;
    }
  },

  async disconnect(profileId: string): Promise<void> {
    if (!isTauri()) {
      console.log('[Mock] Disconnected:', profileId);
      return;
    }
    await invoke('disconnect', { profileId });
  },

  async respondHostKeyPrompt(requestId: string, decision: HostKeyDecision): Promise<boolean> {
    if (!isTauri()) {
      console.log('[Mock] respondHostKeyPrompt:', requestId, decision);
      return true;
    }
    return await invoke<boolean>('respond_host_key_prompt', {
      requestId,
      decision,
    });
  },

  async getPendingHostKeyPrompts(): Promise<HostKeyPromptRequest[]> {
    if (!isTauri()) {
      return [];
    }
    return await invoke<HostKeyPromptRequest[]>('get_pending_host_key_prompts');
  },

  async listDir(profileId: string | undefined, path: string): Promise<FileEntry[]> {
    if (!isTauri()) {
      return MOCK_REMOTE_FILES[path] || [];
    }
    return await invoke<FileEntry[]>('storage_list_dir', {
      profileId: profileId || null,
      path,
    });
  },

  async createDir(profileId: string | undefined, path: string): Promise<void> {
    if (!isTauri()) {
      console.log('[Mock] createDir:', path);
      return;
    }
    await invoke('storage_create_dir', {
      profileId: profileId || null,
      path,
    });
  },

  async createFile(profileId: string | undefined, path: string): Promise<void> {
    if (!isTauri()) {
      console.log('[Mock] createFile:', path);
      return;
    }
    await invoke('storage_create_file', { profileId: profileId || null, path });
  },

  async copyItem(profileId: string | undefined, srcPath: string, dstPath: string, isDir: boolean): Promise<void> {
    if (!isTauri()) {
      console.log('[Mock] copy:', srcPath, '->', dstPath);
      return;
    }
    await invoke('storage_copy', { profileId: profileId || null, srcPath, dstPath, isDir });
  },

  /** Generates a time-limited download URL for an S3 object. */
  async presignedUrl(profileId: string | undefined, path: string, expiresInSecs: number): Promise<string> {
    if (!isTauri()) return `https://example.com/mock-bucket${path}?X-Amz-Expires=${expiresInSecs}`;
    return await invoke<string>('storage_presigned_url', { profileId: profileId || null, path, expiresInSecs });
  },

  async dirSize(profileId: string | undefined, path: string): Promise<DirSize> {
    if (!isTauri()) return { total_bytes: 0, file_count: 0, dir_count: 0, skipped_entries: 0 };
    return await invoke<DirSize>('storage_dir_size', { profileId: profileId || null, path });
  },

  async deleteFile(profileId: string | undefined, path: string, isDir: boolean): Promise<void> {
    if (!isTauri()) {
      console.log('[Mock] delete:', path, isDir);
      return;
    }
    await invoke('storage_delete', {
      profileId: profileId || null,
      path,
      isDir,
    });
  },

  async renameFile(profileId: string | undefined, oldPath: string, newPath: string): Promise<void> {
    if (!isTauri()) {
      console.log('[Mock] rename:', oldPath, '->', newPath);
      return;
    }
    await invoke('storage_rename', {
      profileId: profileId || null,
      oldPath,
      newPath,
    });
  },

  async setPermissions(
    profileId: string | undefined,
    path: string,
    mode?: number | null,
    owner?: string | null,
    group?: string | null,
    recursive = false
  ): Promise<void> {
    if (!isTauri()) {
      console.log('[Mock] setPermissions:', path, mode?.toString(8), owner, group, recursive);
      return;
    }
    await invoke('storage_set_permissions', {
      profileId: profileId || null,
      path,
      mode: mode ?? null,
      owner: owner || null,
      group: group || null,
      recursive,
    });
  },

  async listIdentities(profileId?: string): Promise<SystemIdentities> {
    if (!isTauri()) {
      return {
        users: ['root', 'www-data', 'ubuntu', 'nginx', 'node'],
        groups: ['root', 'www-data', 'staff', 'admin', 'docker'],
      };
    }
    return await invoke<SystemIdentities>('storage_list_identities', {
      profileId: profileId || null,
    });
  },

  async readPreview(
    profileId: string | undefined,
    path: string,
    maxBytes = 2 * 1024 * 1024
  ): Promise<string> {
    if (!isTauri()) {
      return (
        MOCK_PREVIEWS[path] ||
        `// Mock preview of ${path}\n// Connect to a real server to read the remote file.`
      );
    }

    const bytes = await invoke<ArrayBuffer>('storage_read_preview', {
      profileId: profileId || null,
      path,
      maxBytes,
    });
    return new TextDecoder('utf-8', { fatal: false }).decode(bytes);
  },

  /** First `maxBytes` bytes of a file, on this computer when `profileId` is `null`. */
  async readPreviewBytes(profileId: string | null, path: string, maxBytes: number): Promise<ArrayBuffer> {
    if (!isTauri()) return new ArrayBuffer(0);
    return profileId === null
      ? await invoke<ArrayBuffer>('local_read_preview', { path, maxBytes })
      : await invoke<ArrayBuffer>('storage_read_preview', { profileId: profileId || null, path, maxBytes });
  },

  async uploadFile(
    profileId: string | undefined,
    transferId: string,
    localPath: string,
    remotePath: string,
    onProgress: (progress: BackendTransferProgress) => void
  ): Promise<void> {
    if (!isTauri()) {
      console.log('[Mock] uploadFile:', localPath, remotePath);
      return;
    }

    const channel = new Channel<BackendTransferProgress>();
    channel.onmessage = onProgress;

    await invoke('storage_upload_file', {
      profileId: profileId || null,
      transferId,
      localPath,
      remotePath,
      progressTx: channel,
    });
  },

  async downloadFile(
    profileId: string | undefined,
    transferId: string,
    remotePath: string,
    localPath: string,
    onProgress: (progress: BackendTransferProgress) => void
  ): Promise<void> {
    if (!isTauri()) {
      console.log('[Mock] downloadFile:', remotePath, localPath);
      return;
    }

    const channel = new Channel<BackendTransferProgress>();
    channel.onmessage = onProgress;

    await invoke('storage_download_file', {
      profileId: profileId || null,
      transferId,
      remotePath,
      localPath,
      progressTx: channel,
    });
  },

  async pauseTransfer(transferId: string): Promise<void> {
    if (!isTauri()) return;
    await invoke('transfer_pause', { transferId });
  },

  async resumeTransfer(transferId: string): Promise<void> {
    if (!isTauri()) return;
    await invoke('transfer_resume', { transferId });
  },

  async cancelTransfer(transferId: string): Promise<void> {
    if (!isTauri()) return;
    await invoke('transfer_cancel', { transferId });
  },

  /** Drops what a failed transfer kept to be resumed (partial file, remote temporary file). */
  async discardTransfer(transferId: string): Promise<void> {
    if (!isTauri()) return;
    await invoke('transfer_discard', { transferId });
  },

  async walkRemote(profileId: string | undefined, path: string): Promise<WalkEntry[]> {
    if (!isTauri()) return [];
    return await invoke<WalkEntry[]>('storage_walk', { profileId: profileId || null, path });
  },

  async ensureRemoteDir(profileId: string | undefined, path: string): Promise<void> {
    if (!isTauri()) return;
    await invoke('storage_ensure_dir', { profileId: profileId || null, path });
  },

  async localIsDir(path: string): Promise<boolean> {
    if (!isTauri()) return false;
    return await invoke<boolean>('local_is_dir', { path });
  },

  async walkLocal(path: string): Promise<{ isDir: boolean; entries: WalkEntry[] }> {
    if (!isTauri()) return { isDir: false, entries: [] };
    const res = await invoke<{ is_dir: boolean; entries: WalkEntry[] }>('local_walk', { path });
    return { isDir: res.is_dir, entries: res.entries };
  },

  async listLocalDir(path?: string): Promise<{ currentPath: string; entries: FileEntry[] }> {
    if (!isTauri()) {
      return {
        currentPath: path || '/',
        entries: [],
      };
    }
    const res = await invoke<{ current_path: string; entries: FileEntry[] }>('local_list_dir', {
      path: path || null,
    });
    return {
      currentPath: res.current_path,
      entries: res.entries,
    };
  },

  async readLocalPreview(path: string, maxBytes = 2 * 1024 * 1024): Promise<string> {
    if (!isTauri()) {
      return `// Mock preview of ${path}`;
    }
    const bytes = await invoke<ArrayBuffer>('local_read_preview', {
      path,
      maxBytes,
    });
    return new TextDecoder('utf-8', { fatal: false }).decode(bytes);
  },

  async createLocalDir(path: string): Promise<void> {
    if (!isTauri()) {
      console.log('[Mock] createLocalDir:', path);
      return;
    }
    await invoke('local_create_dir', { path });
  },

  async createLocalFile(path: string): Promise<void> {
    if (!isTauri()) {
      console.log('[Mock] createLocalFile:', path);
      return;
    }
    await invoke('local_create_file', { path });
  },

  async copyLocalItem(srcPath: string, dstPath: string): Promise<void> {
    if (!isTauri()) {
      console.log('[Mock] copyLocalItem:', srcPath, '->', dstPath);
      return;
    }
    await invoke('local_copy', { srcPath, dstPath });
  },

  async localDirSize(path: string): Promise<DirSize> {
    if (!isTauri()) return { total_bytes: 0, file_count: 0, dir_count: 0, skipped_entries: 0 };
    return await invoke<DirSize>('local_dir_size', { path });
  },

  async deleteLocalItem(path: string): Promise<void> {
    if (!isTauri()) {
      console.log('[Mock] deleteLocalItem:', path);
      return;
    }
    await invoke('local_delete', { path });
  },

  async renameLocalItem(oldPath: string, newPath: string): Promise<void> {
    if (!isTauri()) {
      console.log('[Mock] renameLocalItem:', oldPath, '->', newPath);
      return;
    }
    await invoke('local_rename', { oldPath, newPath });
  },

  async setLocalPermissions(
    path: string,
    mode?: number | null,
    owner?: string | null,
    group?: string | null,
    recursive = false
  ): Promise<void> {
    if (!isTauri()) {
      console.log('[Mock] setLocalPermissions:', path, mode?.toString(8), owner, group, recursive);
      return;
    }
    await invoke('local_set_permissions', {
      path,
      mode: mode ?? null,
      owner: owner || null,
      group: group || null,
      recursive,
    });
  },

  async listLocalIdentities(): Promise<SystemIdentities> {
    if (!isTauri()) {
      return {
        users: ['root', 'staff', 'admin'],
        groups: ['root', 'staff', 'wheel', 'admin'],
      };
    }
    return await invoke<SystemIdentities>('local_list_identities');
  },

  /** Downloads a remote file, opens it in a local text editor and uploads it back on each save. */
  async localEditOpen(profileId: string, remotePath: string): Promise<LocalEditInfo> {
    if (!isTauri()) {
      throw new Error('Local editing requires the desktop app');
    }
    return await invoke<LocalEditInfo>('local_edit_open', { profileId, remotePath });
  },

  async localEditList(): Promise<LocalEditInfo[]> {
    if (!isTauri()) return [];
    return await invoke<LocalEditInfo[]>('local_edit_list');
  },

  async localEditResolve(id: string, action: LocalEditAction): Promise<void> {
    if (!isTauri()) return;
    await invoke('local_edit_resolve', { id, action });
  },

  /** Stops syncing the file and deletes its local copy. */
  async localEditClose(id: string): Promise<void> {
    if (!isTauri()) return;
    await invoke('local_edit_close', { id });
  },

  async saveSecret(profileId: string, secret: string): Promise<void> {
    if (!isTauri()) return;
    await invoke('save_secret', { profileId, secret });
  },

  /** Whether a secret is stored in the OS keyring. The secret itself never reaches the webview. */
  async hasSecret(profileId: string): Promise<boolean> {
    if (!isTauri()) return false;
    return await invoke<boolean>('has_secret', { profileId });
  },

  /** Copies a stored secret inside the OS keyring without exposing it to the webview. */
  async copySecret(fromProfileId: string, toProfileId: string): Promise<boolean> {
    if (!isTauri()) return false;
    return await invoke<boolean>('copy_secret', { fromProfileId, toProfileId });
  },

  async deleteSecret(profileId: string): Promise<void> {
    if (!isTauri()) return;
    await invoke('delete_secret', { profileId });
  },

  async loadProfiles(): Promise<ConnectionProfile[]> {
    if (!isTauri()) {
      const stored = localStorage.getItem('orbit_connections');
      return stored ? JSON.parse(stored) : [];
    }
    return await invoke<ConnectionProfile[]>('load_profiles');
  },

  async saveProfile(profile: ConnectionProfile): Promise<void> {
    if (!isTauri()) {
      const stored = localStorage.getItem('orbit_connections');
      const list: ConnectionProfile[] = stored ? JSON.parse(stored) : [];
      const idx = list.findIndex((p) => p.id === profile.id);
      if (idx >= 0) {
        list[idx] = profile;
      } else {
        list.push(profile);
      }
      localStorage.setItem('orbit_connections', JSON.stringify(list));
      return;
    }
    await invoke('save_profile', { profile });
  },

  /** Moves profiles to `folder` atomically, changing only their folder. Unknown ids are skipped. */
  async setProfilesFolder(ids: string[], folder: string | undefined): Promise<FolderUpdate[]> {
    if (!isTauri()) {
      const stored = localStorage.getItem('orbit_connections');
      const list: ConnectionProfile[] = stored ? JSON.parse(stored) : [];
      const wanted = new Set(ids);
      const moved = list.filter((p) => wanted.has(p.id));
      for (const p of moved) p.folder = folder;
      localStorage.setItem('orbit_connections', JSON.stringify(list));
      return moved.map((p) => ({ id: p.id, folder: folder ?? null, overriddenFields: null }));
    }
    return await invoke<FolderUpdate[]>('set_profiles_folder', { ids, folder: folder ?? null });
  },

  async importProfiles(profiles: ConnectionProfile[]): Promise<number> {
    if (!isTauri()) {
      const stored = localStorage.getItem('orbit_connections');
      const list: ConnectionProfile[] = stored ? JSON.parse(stored) : [];
      for (const p of profiles) {
        const idx = list.findIndex((item) => item.id === p.id);
        if (idx >= 0) list[idx] = p;
        else list.push(p);
      }
      localStorage.setItem('orbit_connections', JSON.stringify(list));
      return profiles.length;
    }
    return await invoke<number>('import_profiles', { profiles });
  },

  async getSharedSources(): Promise<SharedSourcesStatus> {
    if (!isTauri()) return { sources: [], warnings: [] };
    return await invoke<SharedSourcesStatus>('get_shared_sources');
  },

  async setSharedSources(sources: string[]): Promise<SharedSourcesStatus> {
    if (!isTauri()) return { sources: [], warnings: [] };
    return await invoke<SharedSourcesStatus>('set_shared_sources', { sources });
  },

  async resetProfileOverride(profileId: string): Promise<void> {
    if (!isTauri()) return;
    await invoke('reset_profile_override', { profileId });
  },

  async readSshConfig(path?: string): Promise<SshConfigImportResult> {
    if (!isTauri()) {
      return { profiles: [], warnings: [] };
    }
    return await invoke<SshConfigImportResult>('read_ssh_config', { path: path || null });
  },

  async deleteProfile(profileId: string): Promise<void> {
    if (!isTauri()) {
      const stored = localStorage.getItem('orbit_connections');
      const list: ConnectionProfile[] = stored ? JSON.parse(stored) : [];
      const filtered = list.filter((p) => p.id !== profileId);
      localStorage.setItem('orbit_connections', JSON.stringify(filtered));
      return;
    }
    await invoke('delete_profile', { profileId });
  },

  async checkAppUpdate(): Promise<UpdateCheckResult> {
    if (!isTauri()) {
      return {
        current_version: APP_VERSION,
        latest_version: APP_VERSION,
        has_update: false,
        release_name: `Orbit v${APP_VERSION}`,
        release_notes: 'Version actuelle (Mock)',
        published_at: new Date().toISOString(),
        release_url: 'https://github.com/matryt/Orbit/releases',
        download_url: null,
        asset_name: null,
      };
    }
    return await invoke<UpdateCheckResult>('check_app_update');
  },

  async openInExternalTerminal(profileId: string, remotePath?: string): Promise<void> {
    if (!isTauri()) {
      console.log('[Mock] openInExternalTerminal', profileId, remotePath);
      return;
    }
    await invoke('open_in_external_terminal', {
      profileId,
      remotePath: remotePath || null,
      exitHint: terminalExitHint(),
    });
  },

  /**
   * Downloads and installs the available update in the backend (through the global proxy when
   * configured). Resolves with the installed version, or null when the release has no signed
   * updater manifest yet.
   */
  async installAppUpdate(onEvent: (event: UpdateInstallEvent) => void): Promise<string | null> {
    const channel = new Channel<UpdateInstallEvent>();
    channel.onmessage = onEvent;
    return await invoke<string | null>('install_app_update', { onEvent: channel });
  },

  async networkGetSettings(): Promise<NetworkSettingsState> {
    if (!isTauri()) return { settings: { ...mockNetwork.settings }, hasPassword: mockNetwork.hasPassword };
    return await invoke<NetworkSettingsState>('network_get_settings');
  },

  /** `password`: undefined keeps the stored proxy password, '' deletes it. */
  async networkSetSettings(settings: NetworkSettings, password?: string): Promise<NetworkSettingsState> {
    if (!isTauri()) {
      mockNetwork.settings = { ...settings, proxy: { ...settings.proxy, password: undefined } };
      if (password !== undefined) mockNetwork.hasPassword = password !== '';
      if (!settings.proxy.username) mockNetwork.hasPassword = false;
      return { settings: { ...mockNetwork.settings }, hasPassword: mockNetwork.hasPassword };
    }
    return await invoke<NetworkSettingsState>('network_set_settings', { settings, password: password ?? null });
  },

  async editorGetSettings(): Promise<EditorSettingsState> {
    if (!isTauri()) return { ...mockEditor };
    return await invoke<EditorSettingsState>('editor_get_settings');
  },

  /** `path`: absolute path of the editor used by local edits, `null` for the system one. */
  async editorSetSettings(path: string | null): Promise<EditorSettingsState> {
    if (!isTauri()) {
      mockEditor.path = path;
      return { ...mockEditor };
    }
    return await invoke<EditorSettingsState>('editor_set_settings', { path });
  },

  async historyGetSettings(): Promise<HistorySettings> {
    if (!isTauri()) return { ...mockHistory.settings };
    return await invoke<HistorySettings>('history_get_settings');
  },

  /** Saves the settings; `clearExisting` also deletes the recorded entries. */
  async historySetSettings(settings: HistorySettings, clearExisting = false): Promise<HistorySettings> {
    if (!isTauri()) {
      mockHistory.settings = { ...settings };
      if (clearExisting) mockHistory.entries = [];
      mockHistory.entries = mockHistory.entries.slice(0, settings.maxEntries);
      return { ...mockHistory.settings };
    }
    return await invoke<HistorySettings>('history_set_settings', { settings, clearExisting });
  },

  /** Inserts or updates an entry; the backend ignores it unless the history is enabled. */
  async historyRecord(entry: HistoryEntry): Promise<void> {
    if (!isTauri()) {
      if (mockHistory.settings.enabled !== true) return;
      const others = mockHistory.entries.filter((e) => e.id !== entry.id);
      mockHistory.entries = [...others, entry]
        .sort((a, b) => b.startedAt - a.startedAt)
        .slice(0, mockHistory.settings.maxEntries);
      return;
    }
    await invoke('history_record', { entry });
  },

  async historyList(): Promise<HistoryEntry[]> {
    if (!isTauri()) return [...mockHistory.entries];
    return await invoke<HistoryEntry[]>('history_list');
  },

  async historyClear(): Promise<void> {
    if (!isTauri()) {
      mockHistory.entries = [];
      return;
    }
    await invoke('history_clear');
  },

  /** Shows the directory of the log files in the file manager. */
  async openLogsDir(): Promise<void> {
    if (!isTauri()) return;
    await invoke('open_logs_dir');
  },

  /** False when other accounts of the computer may read the log files. */
  async logsDirIsPrivate(): Promise<boolean> {
    if (!isTauri()) return true;
    return await invoke<boolean>('logs_dir_is_private');
  },
};
