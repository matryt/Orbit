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
  canDelete: boolean;
  /** Drop local customisations of a shared profile. */
  canReset: boolean;
}

export function profileActions(profile: ConnectionProfile): ProfileActions {
  if (isOrphanProfile(profile)) {
    return { canConnect: false, canEdit: false, canDelete: true, canReset: false };
  }
  if (isSharedProfile(profile)) {
    return {
      canConnect: true,
      canEdit: true,
      canDelete: false,
      canReset: (profile.overriddenFields?.length ?? 0) > 0,
    };
  }
  return { canConnect: true, canEdit: true, canDelete: true, canReset: false };
}

export const ORPHAN_PROFILE_MESSAGE =
  "Ce profil n'existe plus dans sa source partagée. Supprimez-le pour nettoyer vos personnalisations.";

