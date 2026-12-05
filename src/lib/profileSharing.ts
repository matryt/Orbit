import type { ConnectionProfile } from '../types';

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

/**
 * Suggests a non-colliding name when duplicating an existing profile:
 * `"Prod"` -> `"Prod (copie)"`, `"Prod (copie 2)"`, etc.
 */
export function suggestDuplicateName(
  sourceName: string,
  existingProfiles: Pick<ConnectionProfile, 'name'>[]
): string {
  const existing = new Set(existingProfiles.map((p) => p.name.trim().toLowerCase()));
  const trimmed = sourceName.trim() || 'Connexion';
  const base = trimmed.replace(/\s+\(copie(?:\s+\d+)?\)$/i, '').trim() || trimmed;

  const first = `${base} (copie)`;
  if (!existing.has(first.toLowerCase())) return first;

  let n = 2;
  while (existing.has(`${base} (copie ${n})`.toLowerCase())) {
    n += 1;
  }
  return `${base} (copie ${n})`;
}

export const ORPHAN_PROFILE_MESSAGE =
  "Ce profil n'existe plus dans sa source partagée. Supprimez-le pour nettoyer vos personnalisations.";


/** Fields that determine where and how a session connects. */
function connectionSignature(p: ConnectionProfile): string {
  return JSON.stringify([
    p.type, p.host, p.port, p.username, p.authType, p.keyPath, p.agentSocket, p.useSudo,
    p.endpoint, p.bucket, p.allBuckets, p.region, p.accessKey, p.bastion ?? null, p.proxy ?? null,
  ]);
}

/**
 * Connected profiles whose live session no longer matches the refreshed definitions: removed,
 * now orphan, or with a changed connection definition. Those sessions must be closed so file
 * operations never target a server the sidebar no longer shows.
 */
export function sessionsToDrop(previous: ConnectionProfile[], next: ConnectionProfile[]): string[] {
  const nextById = new Map(next.map((p) => [p.id, p]));
  return previous
    .filter((old) => old.status === 'connected')
    .filter((old) => {
      const fresh = nextById.get(old.id);
      return !fresh || Boolean(fresh.orphan) || connectionSignature(fresh) !== connectionSignature(old);
    })
    .map((old) => old.id);
}

/**
 * Whether editing `previous` into `edited` invalidates its live session. Must be evaluated
 * before the store replaces the old definition, otherwise the comparison sees no change.
 */
export function editInvalidatesSession(previous: ConnectionProfile | undefined, edited: ConnectionProfile): boolean {
  if (!previous) return false;
  return sessionsToDrop([previous], [edited]).length > 0;
}
