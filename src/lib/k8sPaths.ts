import type { ConnectionProfile } from '../types/index.ts';
import { isAllBucketsRoot, isRcloneCryptProfile } from './s3Utils.ts';

/**
 * Level of a Kubernetes virtual path (mirrors `src-tauri/src/k8s/path.rs`).
 *
 * Without a namespace in the profile: `/` lists namespaces, `/<ns>` pods, `/<ns>/<pod>`
 * containers, and anything deeper is a file or folder in a container. With a namespace in the
 * profile, the namespace level is left out.
 */
export type K8sLevel = 'cluster' | 'namespace' | 'pod' | 'file';

type K8sProfile = Pick<ConnectionProfile, 'type' | 'namespace'>;

function segments(path: string): string[] {
  return path.split('/').filter((s) => s.length > 0);
}

function fixedNamespace(profile: K8sProfile): string | undefined {
  const ns = (profile.namespace ?? '').trim();
  return ns || undefined;
}

/** Profile types Orbit opens a live session for. */
export function isConnectableProfile(profile?: Pick<ConnectionProfile, 'type'> | null): boolean {
  return profile?.type === 'sftp' || profile?.type === 's3' || profile?.type === 'k8s';
}

export function isK8sProfile(profile?: Pick<ConnectionProfile, 'type'> | null): boolean {
  return profile?.type === 'k8s';
}

export function k8sLevel(profile: K8sProfile, path: string): K8sLevel {
  const depth = segments(path).length + (fixedNamespace(profile) ? 1 : 0);
  if (depth === 0) return 'cluster';
  if (depth === 1) return 'namespace';
  if (depth === 2) return 'pod';
  return 'file';
}

/**
 * True when `path` of a Kubernetes profile lists generated entries (namespaces, pods or
 * containers) that cannot be created, renamed, deleted or downloaded.
 */
export function isK8sVirtualListing(profile: K8sProfile | undefined | null, path: string): boolean {
  return Boolean(profile && isK8sProfile(profile) && k8sLevel(profile, path) !== 'file');
}

/** True when `path` designates a pod or a container: kubectl shell / logs / port-forward work. */
export function isK8sPodOrBelow(profile: K8sProfile | undefined | null, path: string): boolean {
  if (!profile || !isK8sProfile(profile)) return false;
  const level = k8sLevel(profile, path);
  return level === 'pod' || level === 'file';
}

/** True when `path` designates a pod (not a container nor a file). */
export function isK8sPod(profile: K8sProfile | undefined | null, path: string): boolean {
  return Boolean(profile && isK8sProfile(profile) && k8sLevel(profile, path) === 'pod');
}

/**
 * True when nothing can be created in `path` nor dropped into it: the root of an all-buckets
 * S3 connection, a bucket encrypted by rclone, or a Kubernetes level above a container's file
 * system.
 */
export function isReadOnlyListing(
  profile: Pick<ConnectionProfile, 'type' | 'allBuckets' | 'rcloneCrypt' | 'namespace'> | undefined | null,
  path: string
): boolean {
  return (
    isAllBucketsRoot(profile ?? undefined, path) ||
    isRcloneCryptProfile(profile) ||
    isK8sVirtualListing(profile, path)
  );
}

/** Path of the pod a Kubernetes path belongs to (`null` above the pod level). */
export function k8sPodPath(profile: K8sProfile, path: string): string | null {
  const parts = segments(path);
  const podDepth = fixedNamespace(profile) ? 1 : 2;
  if (parts.length < podDepth) return null;
  return `/${parts.slice(0, podDepth).join('/')}`;
}
