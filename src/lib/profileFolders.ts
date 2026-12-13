/**
 * Sidebar folders for connection profiles.
 *
 * A folder is only a label stored on each profile (`profile.folder`): folders are flat, exist as
 * long as one profile is in them, and are matched case-insensitively ("prod" joins "Prod").
 */
import type { ConnectionProfile } from '../types/index.ts';

export const MAX_FOLDER_NAME_LENGTH = 64;
export const COLLAPSED_FOLDERS_STORAGE_KEY = 'orbit_collapsed_folders';

type FolderStorage = Pick<Storage, 'getItem' | 'setItem'>;

export interface ProfileFolder<P> {
  name: string;
  profiles: P[];
}

export interface GroupedProfiles<P> {
  folders: ProfileFolder<P>[];
  /** Profiles without a folder, shown after the folders. */
  ungrouped: P[];
}

/** Trimmed folder name, or `undefined` for "no folder". */
export function normalizeFolderName(raw: string | null | undefined): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  return trimmed ? trimmed : undefined;
}

/** Case-insensitive identity of a folder; locale-independent so grouping never varies by locale. */
export function folderKey(name: string): string {
  return name.trim().toLowerCase();
}

/**
 * Caps a folder name at `MAX_FOLDER_NAME_LENGTH` UTF-16 units without splitting a surrogate
 * pair (a lone surrogate is rejected by the backend), then trims it.
 */
export function truncateFolderName(name: string): string {
  let cut = name.slice(0, MAX_FOLDER_NAME_LENGTH);
  const last = cut.charCodeAt(cut.length - 1);
  if (last >= 0xd800 && last <= 0xdbff) cut = cut.slice(0, -1);
  return cut.trim();
}

/** Translatable error of an invalid folder name (key in the `common` namespace). */
export interface FolderNameError {
  key: 'folders.nameTooLong';
  params: { max: number };
}

/** Error for an invalid folder name, `null` when valid (blank means "no folder"). */
export function validateFolderName(raw: string): FolderNameError | null {
  const name = normalizeFolderName(raw);
  if (name && name.length > MAX_FOLDER_NAME_LENGTH) {
    return { key: 'folders.nameTooLong', params: { max: MAX_FOLDER_NAME_LENGTH } };
  }
  return null;
}

/** Existing folder names, deduplicated case-insensitively and sorted. */
export function listFolders(profiles: Pick<ConnectionProfile, 'folder'>[]): string[] {
  const byKey = new Map<string, string>();
  for (const p of profiles) {
    const name = normalizeFolderName(p.folder);
    if (name && !byKey.has(folderKey(name))) byKey.set(folderKey(name), name);
  }
  return [...byKey.values()].sort((a, b) => a.localeCompare(b, undefined, { sensitivity: 'base', numeric: true }));
}

/** Reuses the spelling of an existing folder that matches `raw` case-insensitively. */
export function resolveFolderName(raw: string | null | undefined, existing: string[]): string | undefined {
  const name = normalizeFolderName(raw);
  if (!name) return undefined;
  return existing.find((f) => folderKey(f) === folderKey(name)) ?? name;
}

/** Groups profiles by folder, keeping their relative order inside each group. */
export function groupProfilesByFolder<P extends Pick<ConnectionProfile, 'folder'>>(profiles: P[]): GroupedProfiles<P> {
  const names = listFolders(profiles);
  const folders: ProfileFolder<P>[] = names.map((name) => ({ name, profiles: [] }));
  const index = new Map(names.map((name, i) => [folderKey(name), i]));
  const ungrouped: P[] = [];
  for (const p of profiles) {
    const name = normalizeFolderName(p.folder);
    if (name) folders[index.get(folderKey(name))!].profiles.push(p);
    else ungrouped.push(p);
  }
  return { folders, ungrouped };
}

/** Profiles currently in `folder` (case-insensitive). */
export function profilesInFolder<P extends Pick<ConnectionProfile, 'folder'>>(profiles: P[], folder: string): P[] {
  const key = folderKey(folder);
  return profiles.filter((p) => {
    const name = normalizeFolderName(p.folder);
    return name !== undefined && folderKey(name) === key;
  });
}

function defaultStorage(): FolderStorage | null {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

/** Keys (see `folderKey`) of the folders collapsed in the sidebar. */
export function loadCollapsedFolders(storage: FolderStorage | null = defaultStorage()): Set<string> {
  try {
    const parsed: unknown = JSON.parse(storage?.getItem(COLLAPSED_FOLDERS_STORAGE_KEY) ?? '[]');
    return new Set(Array.isArray(parsed) ? parsed.filter((k): k is string => typeof k === 'string') : []);
  } catch {
    return new Set();
  }
}

export function saveCollapsedFolders(keys: Set<string>, storage: FolderStorage | null = defaultStorage()): void {
  try {
    storage?.setItem(COLLAPSED_FOLDERS_STORAGE_KEY, JSON.stringify([...keys].sort()));
  } catch {
    // Persistence is best effort (private mode, quota...).
  }
}
