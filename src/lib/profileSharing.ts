import type { ConnectionProfile, ProxyType, SshAuthType, StorageType } from '../types';

/** Profile defined in a shared file (e.g. a git repository) and customised locally. */
export function isSharedProfile(profile: Pick<ConnectionProfile, 'sharedSource' | 'orphan'>): boolean {
  return Boolean(profile.sharedSource) && !profile.orphan;
}

/** Local override whose shared profile disappeared: it cannot be used anymore. */
export function isOrphanProfile(profile: Pick<ConnectionProfile, 'orphan'>): boolean {
  return Boolean(profile.orphan);
}

export interface ProfileActions {
  canConnect: boolean;
  canEdit: boolean;
  canDuplicate: boolean;
  canDelete: boolean;
  /** Drop local customisations of a shared profile. */
  canReset: boolean;
}

export function profileActions(profile: ConnectionProfile): ProfileActions {
  if (isOrphanProfile(profile)) {
    return { canConnect: false, canEdit: false, canDuplicate: false, canDelete: true, canReset: false };
  }
  if (isSharedProfile(profile)) {
    return {
      canConnect: true,
      canEdit: true,
      canDuplicate: true,
      canDelete: false,
      canReset: (profile.overriddenFields?.length ?? 0) > 0,
    };
  }
  return { canConnect: true, canEdit: true, canDuplicate: true, canDelete: true, canReset: false };
}

/** Localized words used to build a duplicate's name. */
export interface DuplicateNameLabels {
  /** Suffix word, e.g. `"copie"` / `"copy"`. */
  copyLabel: string;
  /** Base name used when the source name is blank. */
  fallbackName: string;
}

/**
 * Suggests a non-colliding name when duplicating an existing profile, e.g. with
 * `copyLabel: "copy"`: `"Prod"` -> `"Prod (copy)"`, `"Prod (copy 2)"`, etc.
 */
export function suggestDuplicateName(
  sourceName: string,
  existingProfiles: Pick<ConnectionProfile, 'name'>[],
  labels: DuplicateNameLabels
): string {
  const existing = new Set(existingProfiles.map((p) => p.name.trim().toLowerCase()));
  const copy = labels.copyLabel;
  const escapedCopy = copy.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const trimmed = sourceName.trim() || labels.fallbackName;
  const base = trimmed.replace(new RegExp(`\\s+\\(${escapedCopy}(?:\\s+\\d+)?\\)$`, 'i'), '').trim() || trimmed;

  const first = `${base} (${copy})`;
  if (!existing.has(first.toLowerCase())) return first;

  let n = 2;
  while (existing.has(`${base} (${copy} ${n})`.toLowerCase())) {
    n += 1;
  }
  return `${base} (${copy} ${n})`;
}

export interface SecretReuseInput {
  source: ConnectionProfile | null | undefined;
  isEdit: boolean;
  storedMain: boolean;
  storedBastion: boolean;
  storedProxy: boolean;
  type: StorageType;
  endpoint: string;
  accessKey: string;
  host: string;
  port: number;
  username: string;
  authType: SshAuthType;
  keyPath?: string;
  bastionEnabled: boolean;
  bastionMode: 'profile' | 'custom';
  bastionHost: string;
  bastionPort: number;
  bastionUsername: string;
  bastionAuthType: SshAuthType;
  bastionKeyPath?: string;
  proxyEnabled: boolean;
  proxyType: ProxyType;
  proxyHost: string;
  proxyPort: number;
  proxyUsername: string;
}

export interface SecretReuseFlags {
  main: boolean;
  bastion: boolean;
  proxy: boolean;
}

const norm = (value?: string): string => (value ?? '').trim();
const defaultKeyPath = (value?: string): string => norm(value) || '~/.ssh/id_ed25519';

/**
 * Determines which stored keyring secrets remain valid for the current form state.
 * When duplicating, secrets are only reusable while the credential identity (S3 endpoint + access
 * key, SSH key file, SSH password host/port/user, or proxy endpoint/user) has not changed.
 */
export function computeSecretReuse(input: SecretReuseInput): SecretReuseFlags {
  const { source, isEdit } = input;
  if (!source || input.type !== source.type) {
    return { main: false, bastion: false, proxy: false };
  }

  let main = false;
  // Kubernetes connections keep no secret: kubectl uses the kubeconfig's credentials.
  if (input.storedMain && input.type !== 'k8s') {
    if (input.type === 's3') {
      main = isEdit || (norm(input.endpoint) === norm(source.endpoint) && norm(input.accessKey) === norm(source.accessKey));
    } else if (input.authType !== 'agent' && input.authType === (source.authType || 'key')) {
      if (isEdit) {
        main = true;
      } else if (input.authType === 'key') {
        main = norm(input.keyPath) === defaultKeyPath(source.keyPath);
      } else {
        main =
          norm(input.host) === norm(source.host) &&
          input.port === (source.port || 22) &&
          norm(input.username) === norm(source.username);
      }
    }
  }

  let bastion = false;
  if (
    input.storedBastion &&
    input.type === 'sftp' &&
    input.bastionEnabled &&
    input.bastionMode === 'custom' &&
    input.bastionAuthType !== 'agent' &&
    input.bastionAuthType === (source.bastion?.authType || 'key')
  ) {
    if (isEdit) {
      bastion = true;
    } else if (source.bastion?.enabled && !source.bastion.profileId) {
      bastion =
        input.bastionAuthType === 'key'
          ? norm(input.bastionKeyPath) === defaultKeyPath(source.bastion.keyPath)
          : norm(input.bastionHost) === norm(source.bastion.host) &&
            input.bastionPort === (source.bastion.port || 22) &&
            norm(input.bastionUsername) === norm(source.bastion.username);
    }
  }

  let proxy = false;
  if (input.storedProxy && input.type === 'sftp' && input.proxyEnabled) {
    if (isEdit) {
      proxy = true;
    } else if (source.proxy?.enabled) {
      const sourceProxyType = source.proxy.proxyType || 'socks5';
      const defaultProxyPort = input.proxyType === 'http' ? 8080 : 1080;
      proxy =
        input.proxyType === sourceProxyType &&
        norm(input.proxyHost) === norm(source.proxy.host) &&
        input.proxyPort === (source.proxy.port || defaultProxyPort) &&
        norm(input.proxyUsername) !== '' &&
        norm(input.proxyUsername) === norm(source.proxy.username);
    }
  }

  return { main, bastion, proxy };
}


/** Fields that determine where and how a session connects. */
function connectionSignature(p: ConnectionProfile): string {
  return JSON.stringify([
    p.type, p.host, p.port, p.username, p.authType, p.keyPath, p.agentSocket, p.useSudo,
    p.endpoint, p.bucket, p.allBuckets, Boolean(p.rcloneCrypt), p.region, p.accessKey, p.bastion ?? null, p.proxy ?? null,
    p.kubeContext, p.namespace, p.kubeconfigPath, p.kubectlPath,
  ]);
}

/**
 * Connected profiles whose live session no longer matches the refreshed definitions: removed,
 * now orphan, or with a changed connection definition. Those sessions must be closed so file
 * operations never target a server the sidebar no longer shows. `elevated` lists the sessions
 * elevated through sudo at runtime, whose in-memory `useSudo` differs from the saved one.
 */
export function sessionsToDrop(
  previous: ConnectionProfile[],
  next: ConnectionProfile[],
  elevated: ReadonlySet<string> = new Set(),
): string[] {
  const nextById = new Map(next.map((p) => [p.id, p]));
  return previous
    .filter((old) => old.status === 'connected')
    .filter((old) => {
      const fresh = nextById.get(old.id);
      if (!fresh || fresh.orphan) return true;
      // A session elevated at runtime has `useSudo: true` in memory only: not a definition change.
      const live = elevated.has(old.id) ? { ...old, useSudo: fresh.useSudo } : old;
      return connectionSignature(fresh) !== connectionSignature(live);
    })
    .map((old) => old.id);
}

/**
 * Whether editing `previous` into `edited` invalidates its live session. Must be evaluated
 * before the store replaces the old definition, otherwise the comparison sees no change.
 */
export function editInvalidatesSession(
  previous: ConnectionProfile | undefined,
  edited: ConnectionProfile,
  elevated: ReadonlySet<string> = new Set(),
): boolean {
  if (!previous) return false;
  return sessionsToDrop([previous], [edited], elevated).length > 0;
}
