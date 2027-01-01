import type { ConnectionProfile } from '../types/index.ts';

/**
 * S3 utility functions for bucket validation and endpoint normalization.
 */

/**
 * Normalizes an S3 endpoint by ensuring it has an http(s) scheme and no trailing slash.
 */
export function normalizeS3Endpoint(endpoint?: string): string | undefined {
  if (!endpoint) return undefined;
  const trimmed = endpoint.trim();
  if (!trimmed) return undefined;

  let url = trimmed;
  if (!url.startsWith('http://') && !url.startsWith('https://')) {
    url = `https://${url}`;
  }
  return url.replace(/\/+$/, '');
}

/**
 * Validates S3 bucket naming according to AWS and S3-compatible rules:
 * - Between 3 and 63 characters long
 * - Consists only of lowercase letters, numbers, dots (.), and hyphens (-)
 * - Begins and ends with a letter or number
 * - Must not be formatted as an IP address
 */
export function isValidBucketName(bucket: string): boolean {
  if (!bucket || typeof bucket !== 'string') return false;
  const trimmed = bucket.trim();
  if (trimmed.length < 3 || trimmed.length > 63) return false;

  // Must consist only of lowercase letters, numbers, dots, and hyphens
  if (!/^[a-z0-9][a-z0-9.-]*[a-z0-9]$/.test(trimmed)) return false;

  // Cannot contain two adjacent periods
  if (trimmed.includes('..')) return false;

  // Cannot be formatted as an IPv4 address
  if (/^\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(trimmed)) return false;

  return true;
}

/**
 * Formats an S3 URI for display: s3://<bucket>/<path>
 */
export function formatS3Uri(bucket: string, key?: string): string {
  const cleanBucket = bucket.trim();
  if (!key) return `s3://${cleanBucket}`;
  const cleanKey = key.trim().replace(/^\/+/, '');
  return cleanKey ? `s3://${cleanBucket}/${cleanKey}` : `s3://${cleanBucket}`;
}

/**
 * True when the endpoint uses plain HTTP to a non-loopback host: presigned links
 * (and the downloaded content) then travel unencrypted over the network.
 */
export function isInsecureRemoteEndpoint(endpoint?: string): boolean {
  const normalized = normalizeS3Endpoint(endpoint);
  if (!normalized || !normalized.startsWith('http://')) return false;
  let host: string;
  try {
    host = new URL(normalized).hostname.toLowerCase();
  } catch {
    return true;
  }
  const isLoopback =
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host === '[::1]' ||
    host === '::1' ||
    /^127\.\d+\.\d+\.\d+$/.test(host);
  return !isLoopback;
}

/**
 * True when browsing the root of an all-buckets S3 connection: entries there are buckets,
 * not objects or folders, so mutations and un-targeted drops must be blocked.
 */
export function isAllBucketsRoot(
  profile?: Pick<ConnectionProfile, 'type' | 'allBuckets'>,
  currentPath?: string
): boolean {
  return (
    profile?.type === 's3' &&
    Boolean(profile.allBuckets) &&
    (currentPath === '/' || currentPath === '')
  );
}

/** True for an S3 bucket encrypted by rclone: Orbit decrypts it but never writes to it. */
export function isRcloneCryptProfile(
  profile?: Pick<ConnectionProfile, 'type' | 'rcloneCrypt'> | null
): boolean {
  return profile?.type === 's3' && Boolean(profile.rcloneCrypt);
}

/**
 * Identifies the path namespace of a connection profile so clipboard entries copied in one
 * namespace (e.g. a pinned S3 bucket) cannot be pasted into a different one (e.g. all-buckets).
 */
export function storageNamespaceKey(
  profile?: Pick<
    ConnectionProfile,
    'type' | 'endpoint' | 'bucket' | 'allBuckets' | 'rcloneCrypt' | 'host' | 'port' | 'username'
    | 'kubeContext' | 'namespace' | 'kubeconfigPath'
  >
): string | null {
  if (!profile) return null;
  if (profile.type === 'k8s') {
    // JSON keeps the fields apart: a path or a context may contain any separator.
    return `k8s:${JSON.stringify([
      (profile.kubeconfigPath || '').trim(),
      (profile.kubeContext || '').trim(),
      (profile.namespace || '').trim(),
    ])}`;
  }
  if (profile.type === 's3') {
    const scope = profile.allBuckets ? '*' : `bucket:${(profile.bucket || '').trim()}`;
    // Names are not the same in the decrypted view of a bucket.
    const view = profile.rcloneCrypt ? ':crypt' : '';
    return `s3:${normalizeS3Endpoint(profile.endpoint) ?? ''}:${scope}${view}`;
  }
  return `sftp:${(profile.host || '').trim()}:${profile.port || 22}:${(profile.username || '').trim()}`;
}
