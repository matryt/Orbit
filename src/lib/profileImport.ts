import { labelFields } from './profileLabel.ts';
import type { ConnectionProfile, BastionConfig, ProxyConfig, SshAuthType, StorageType } from '../types/index.ts';
import { normalizeFolderName, truncateFolderName } from './profileFolders.ts';

/** Valid Kubernetes namespace (DNS-1123), as checked by the backend. */
const K8S_NAMESPACE = /^[a-z0-9]([-a-z0-9.]*[a-z0-9])?$/;

/** Keys (in the `modals` namespace) of the profile field validation errors. */
export type ImportValidationKey =
  | 'import.validation.hostEmpty'
  | 'import.validation.hostTooLong'
  | 'import.validation.hostForbiddenChar'
  | 'import.validation.hostLeadingDash'
  | 'import.validation.usernameTooLong'
  | 'import.validation.usernameControlChar'
  | 'import.validation.usernameLeadingDash'
  | 'import.validation.endpointProtocol'
  | 'import.validation.endpointMetadata'
  | 'import.validation.endpointInvalid'
  | 'import.validation.namespaceInvalid';

/** Keys (in the `modals` namespace) of the import warnings. */
export type ImportWarningKey =
  | 'import.warnings.notAnObject'
  | 'import.warnings.profileSkipped'
  | 'import.warnings.s3ProfileSkipped'
  | 'import.warnings.bastionSkipped'
  | 'import.warnings.jsonSyntax'
  | 'import.warnings.jsonInvalid'
  | 'import.warnings.ambiguousBastion'
  | 'import.warnings.k8sLocalPathsIgnored';

/**
 * Translatable message (key in the `modals` namespace). A warning caused by a field validation
 * error carries it in `cause`, rendered through the warning's `{{cause}}` placeholder.
 */
export interface ImportMessage {
  key: ImportValidationKey | ImportWarningKey;
  params?: Record<string, string | number>;
  cause?: ImportMessage;
}

/** Result of a field validator: `error` is set when `valid` is false. */
export interface ValidationResult {
  valid: boolean;
  error?: ImportMessage;
}

const MAX_HOST_LEN = 253;
const FORBIDDEN_HOST_CHARS = /[\s\x00-\x1f\x7f,#*?!\[\]@|\/\\;]/;

/**
 * Validates that an SSH host name is safe (mirrors `validate_ssh_host` in Rust).
 * Rejects injection characters, line breaks, spaces and metacharacters.
 */
export function validateSshHostString(host: string): ValidationResult {
  const trimmed = host.trim();
  if (!trimmed) {
    return { valid: false, error: { key: 'import.validation.hostEmpty' } };
  }
  if (trimmed.length > MAX_HOST_LEN) {
    return { valid: false, error: { key: 'import.validation.hostTooLong', params: { max: MAX_HOST_LEN } } };
  }
  if (FORBIDDEN_HOST_CHARS.test(trimmed)) {
    return { valid: false, error: { key: 'import.validation.hostForbiddenChar' } };
  }
  // `ssh` would read a leading dash as an option (`-oProxyCommand=...` runs a local command).
  if (trimmed.startsWith('-')) {
    return { valid: false, error: { key: 'import.validation.hostLeadingDash' } };
  }
  return { valid: true };
}

const MAX_USERNAME_LEN = 256;

/**
 * Validates an SSH user name (mirrors `validate_ssh_username` in Rust): no control characters
 * and no leading dash, which `ssh` would parse as an option in the external terminal.
 */
export function validateSshUsername(user: string | undefined): ValidationResult {
  if (user === undefined) return { valid: true };
  if (user.length > MAX_USERNAME_LEN) {
    return { valid: false, error: { key: 'import.validation.usernameTooLong', params: { max: MAX_USERNAME_LEN } } };
  }
  if (/[\x00-\x1f\x7f-\x9f]/.test(user)) {
    return { valid: false, error: { key: 'import.validation.usernameControlChar' } };
  }
  if (user.trimStart().startsWith('-')) {
    return { valid: false, error: { key: 'import.validation.usernameLeadingDash' } };
  }
  return { valid: true };
}

const METADATA_HOSTNAMES = new Set([
  'metadata.google.internal',
  'metadata.goog',
  'metadata',
  'instance-data',
  'instance-data.ec2.internal',
  // Alibaba Cloud instance metadata.
  '100.100.100.200',
  // AWS IMDS over IPv6.
  'fd00:ec2::254',
]);

/** Parses a dotted IPv4 address; `null` when `host` is not one. */
function parseIpv4(host: string): number[] | null {
  const parts = host.split('.');
  if (parts.length !== 4) return null;
  const bytes = parts.map((p) => (/^\d{1,3}$/.test(p) ? Number(p) : NaN));
  return bytes.every((b) => b >= 0 && b <= 255) ? bytes : null;
}

/**
 * True when `hostname` (as returned by `URL.hostname`, already normalised by the URL parser:
 * decimal/hex IPv4 forms are rewritten to dotted form) targets a cloud metadata service.
 * Exported for tests.
 */
export function isMetadataHost(hostname: string): boolean {
  // IPv6 literals keep their brackets in `URL.hostname`; a trailing dot is a valid FQDN form.
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (METADATA_HOSTNAMES.has(host)) return true;

  // IPv4-mapped IPv6 (`::ffff:169.254.169.254` is normalised to `::ffff:a9fe:a9fe`).
  const mapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(host);
  if (mapped) {
    const hi = parseInt(mapped[1], 16);
    return hi >> 8 === 169 && (hi & 0xff) === 254;
  }

  const v4 = parseIpv4(host);
  // The whole IPv4 link-local range: every cloud exposes its metadata service there.
  return v4 !== null && v4[0] === 169 && v4[1] === 254;
}

/**
 * Validates a custom S3 endpoint against SSRF attacks (e.g. AWS IMDSv1 169.254.169.254).
 */
export function validateS3EndpointUrl(endpoint: string | undefined): ValidationResult {
  if (!endpoint || !endpoint.trim()) {
    return { valid: true };
  }
  const trimmed = endpoint.trim();
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return { valid: false, error: { key: 'import.validation.endpointProtocol' } };
    }
    if (isMetadataHost(parsed.hostname)) {
      return { valid: false, error: { key: 'import.validation.endpointMetadata' } };
    }
    return { valid: true };
  } catch {
    return { valid: false, error: { key: 'import.validation.endpointInvalid' } };
  }
}

/**
 * Checks that a profile ID is safe and contains no ':', preventing any collision with the
 * keychain secrets (`{id}:bastion` or `{id}:proxy`).
 */
export function isSafeProfileId(id: string | undefined | null): boolean {
  if (!id || typeof id !== 'string') return false;
  return /^[a-zA-Z0-9_\-]+$/.test(id) && !id.includes(':');
}

/**
 * Validates that a port number is a strict integer between 1 and 65535.
 */
export function isValidPort(p: unknown): p is number {
  return typeof p === 'number' && Number.isInteger(p) && p >= 1 && p <= 65535;
}

/**
 * Generates a safe profile identifier that cannot collide.
 */
export function generateSafeProfileId(): string {
  const rand = Math.floor(Math.random() * 900000) + 100000;
  return `prof-${Date.now()}-${rand}`;
}

/**
 * Validates and sanitizes an imported profile (JSON or converted).
 * `defaultName` (already translated by the caller) names a profile that has none.
 */
export function sanitizeImportedProfile(
  raw: any,
  existingIds: Set<string>,
  defaultName: string
): { profile: ConnectionProfile | null; warnings: ImportMessage[]; originalId?: string } {
  if (!raw || typeof raw !== 'object') {
    return { profile: null, warnings: [{ key: 'import.warnings.notAnObject' }] };
  }

  const type: StorageType = raw.type === 's3' ? 's3' : raw.type === 'k8s' ? 'k8s' : 'sftp';
  const name = typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim() : defaultName;
  const warnings: ImportMessage[] = [];

  // ID Validation & Collision Prevention
  const rawId = typeof raw.id === 'string' && raw.id.trim() ? raw.id.trim() : undefined;
  let id = rawId || '';
  if (!id || !isSafeProfileId(id) || existingIds.has(id)) {
    id = generateSafeProfileId();
  }

  const isFavorite = Boolean(raw.isFavorite ?? true);
  const rawFolder = normalizeFolderName(raw.folder);
  const folder = rawFolder && truncateFolderName(rawFolder);

  if (type === 'k8s') {
    const text = (value: unknown): string | undefined =>
      typeof value === 'string' && value.trim() ? value.trim() : undefined;
    const namespace = text(raw.namespace);
    if (namespace && !K8S_NAMESPACE.test(namespace)) {
      warnings.push({
        key: 'import.warnings.profileSkipped',
        params: { name },
        cause: { key: 'import.validation.namespaceInvalid' },
      });
      return { profile: null, warnings, originalId: rawId };
    }
    // The kubectl and kubeconfig paths choose local programs to run (kubectl, and the
    // credential plugins a kubeconfig declares): an imported file must not decide them.
    if (text(raw.kubeconfigPath) || text(raw.kubectlPath)) {
      warnings.push({ key: 'import.warnings.k8sLocalPathsIgnored', params: { name } });
    }
    const profile: ConnectionProfile = {
      id,
      name,
      type: 'k8s',
      kubeContext: text(raw.kubeContext),
      namespace,
      isFavorite,
      ...(folder ? { folder } : {}),
      ...labelFields(raw),
      status: 'idle',
    };
    return { profile, warnings, originalId: rawId };
  }

  if (type === 'sftp') {
    const rawHost = typeof raw.host === 'string' ? raw.host : '';
    const hostCheck = validateSshHostString(rawHost);
    if (!hostCheck.valid) {
      warnings.push({ key: 'import.warnings.profileSkipped', params: { name }, cause: hostCheck.error });
      return { profile: null, warnings, originalId: rawId };
    }

    const port = isValidPort(raw.port) ? raw.port : 22;
    const username = typeof raw.username === 'string' ? raw.username.trim() : undefined;
    const userCheck = validateSshUsername(username);
    if (!userCheck.valid) {
      warnings.push({ key: 'import.warnings.profileSkipped', params: { name }, cause: userCheck.error });
      return { profile: null, warnings, originalId: rawId };
    }
    const authType: SshAuthType | undefined =
      raw.authType === 'agent' || raw.authType === 'key' || raw.authType === 'password'
        ? raw.authType
        : undefined;
    const keyPath = typeof raw.keyPath === 'string' && raw.keyPath.trim() ? raw.keyPath.trim() : undefined;
    const agentSocket =
      typeof raw.agentSocket === 'string' && raw.agentSocket.trim() ? raw.agentSocket.trim() : undefined;
    const useSudo = raw.useSudo === true;

    let bastion: BastionConfig | undefined = undefined;
    if (raw.bastion && typeof raw.bastion === 'object' && raw.bastion.enabled) {
      const bHost = typeof raw.bastion.host === 'string' ? raw.bastion.host.trim() : undefined;
      const bPid = typeof raw.bastion.profileId === 'string' ? raw.bastion.profileId.trim() : undefined;
      const bAuthType: SshAuthType | undefined =
        raw.bastion.authType === 'agent' || raw.bastion.authType === 'key' || raw.bastion.authType === 'password'
          ? raw.bastion.authType
          : undefined;

      const bUsername = typeof raw.bastion.username === 'string' ? raw.bastion.username.trim() : undefined;
      const bUserCheck = validateSshUsername(bUsername);

      if (!bUserCheck.valid) {
        warnings.push({ key: 'import.warnings.bastionSkipped', params: { name }, cause: bUserCheck.error });
      } else if (bHost) {
        const bHostCheck = validateSshHostString(bHost);
        if (!bHostCheck.valid) {
          warnings.push({ key: 'import.warnings.bastionSkipped', params: { name }, cause: bHostCheck.error });
        } else {
          bastion = {
            enabled: true,
            profileId: bPid || undefined,
            host: bHost,
            port: isValidPort(raw.bastion.port) ? raw.bastion.port : 22,
            username: bUsername,
            authType: bAuthType,
            keyPath: typeof raw.bastion.keyPath === 'string' ? raw.bastion.keyPath.trim() : undefined,
            agentSocket: typeof raw.bastion.agentSocket === 'string' ? raw.bastion.agentSocket.trim() : undefined,
          };
        }
      } else if (bPid) {
        bastion = {
          enabled: true,
          profileId: bPid,
        };
      }
    }

    let proxy: ProxyConfig | undefined = undefined;
    if (raw.proxy && typeof raw.proxy === 'object' && raw.proxy.enabled) {
      const pHost = typeof raw.proxy.host === 'string' ? raw.proxy.host.trim() : '';
      if (pHost) {
        proxy = {
          enabled: true,
          proxyType: raw.proxy.proxyType === 'http' ? 'http' : 'socks5',
          host: pHost,
          port: isValidPort(raw.proxy.port) ? raw.proxy.port : 1080,
          username: typeof raw.proxy.username === 'string' ? raw.proxy.username.trim() : undefined,
        };
      }
    }

    const profile: ConnectionProfile = {
      id,
      name,
      type: 'sftp',
      host: rawHost,
      port,
      username,
      authType,
      keyPath,
      agentSocket,
      isFavorite,
      ...(folder ? { folder } : {}),
      ...labelFields(raw),
      status: 'idle',
      useSudo,
      bastion,
      proxy,
    };

    return { profile, warnings, originalId: rawId };
  } else {
    // S3 Profile
    const endpoint = typeof raw.endpoint === 'string' ? raw.endpoint.trim() : undefined;
    const epCheck = validateS3EndpointUrl(endpoint);
    if (!epCheck.valid) {
      warnings.push({ key: 'import.warnings.s3ProfileSkipped', params: { name }, cause: epCheck.error });
      return { profile: null, warnings, originalId: rawId };
    }

    const allBuckets = raw.allBuckets === true;
    const bucket = typeof raw.bucket === 'string' ? raw.bucket.trim() : '';
    const region = typeof raw.region === 'string' ? raw.region.trim() : undefined;
    const accessKey = typeof raw.accessKey === 'string' ? raw.accessKey.trim() : undefined;

    const profile: ConnectionProfile = {
      id,
      name,
      type: 's3',
      endpoint,
      bucket: allBuckets ? undefined : bucket,
      ...(allBuckets ? { allBuckets: true } : {}),
      ...(raw.rcloneCrypt === true && !allBuckets ? { rcloneCrypt: true } : {}),
      region,
      accessKey,
      isFavorite,
      ...(folder ? { folder } : {}),
      ...labelFields(raw),
      status: 'idle',
    };

    return { profile, warnings, originalId: rawId };
  }
}

/**
 * Parses and validates a JSON string holding a list of Orbit profiles.
 * `defaultName` (already translated by the caller) names the profiles that have none.
 */
export function parseAndValidateProfilesJson(
  jsonContent: string,
  existingProfiles: ConnectionProfile[],
  defaultName: string
): { profiles: ConnectionProfile[]; warnings: ImportMessage[] } {
  const existingIds = new Set(existingProfiles.map((p) => p.id));
  const warnings: ImportMessage[] = [];
  let parsed: unknown;

  try {
    parsed = JSON.parse(jsonContent);
  } catch (err: any) {
    return {
      profiles: [],
      // The parser's detail comes from the JS engine and is not translated.
      warnings: [
        err?.message
          ? { key: 'import.warnings.jsonSyntax', params: { detail: String(err.message) } }
          : { key: 'import.warnings.jsonInvalid' },
      ],
    };
  }

  const items = Array.isArray(parsed) ? parsed : [parsed];
  const validProfiles: ConnectionProfile[] = [];

  const originalIdCounts = new Map<string, number>();
  for (const item of items) {
    if (item && typeof item === 'object' && typeof item.id === 'string' && item.id.trim()) {
      const orig = item.id.trim();
      originalIdCounts.set(orig, (originalIdCounts.get(orig) || 0) + 1);
    }
  }

  const idMapping = new Map<string, string | null>();

  for (const item of items) {
    const res = sanitizeImportedProfile(item, existingIds, defaultName);
    if (res) {
      warnings.push(...res.warnings);
      if (res.profile) {
        if (res.originalId) {
          const count = originalIdCounts.get(res.originalId) || 1;
          if (count > 1) {
            idMapping.set(res.originalId, null); // Ambiguous
          } else if (res.originalId !== res.profile.id) {
            idMapping.set(res.originalId, res.profile.id);
          }
        }
        validProfiles.push(res.profile);
        existingIds.add(res.profile.id);
      }
    }
  }

  // Remap bastion.profileId if the referenced ID was changed/regenerated in this batch
  for (const profile of validProfiles) {
    if (profile.bastion?.profileId) {
      if (idMapping.has(profile.bastion.profileId)) {
        const remapped = idMapping.get(profile.bastion.profileId);
        if (remapped) {
          profile.bastion.profileId = remapped;
        } else {
          warnings.push({
            key: 'import.warnings.ambiguousBastion',
            params: { name: profile.name, id: profile.bastion.profileId },
          });
          profile.bastion.profileId = undefined;
          if (!profile.bastion.host || !profile.bastion.host.trim()) {
            profile.bastion.enabled = false;
          }
        }
      }
      // If the referenced profileId is still not safe, strip it
      if (!isSafeProfileId(profile.bastion.profileId)) {
        profile.bastion.profileId = undefined;
        if (!profile.bastion.host || !profile.bastion.host.trim()) {
          profile.bastion.enabled = false;
        }
      }
    }
  }

  return { profiles: validProfiles, warnings };
}
