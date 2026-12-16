import type { TransferGroup, TransferItem, WalkEntry } from '../types';
import { joinPath, splitPath } from './transferConflicts.ts';
import { isWindowsLocalPath, toWindowsSafeName } from './pathUtils.ts';
import type { TransferRequest } from './transferConflicts.ts';
import { isFinishedStatus } from './transferQueue.ts';

export type GroupStatus =
  | 'scanning'
  | 'queued'
  | 'transferring'
  | 'paused'
  | 'completed'
  | 'failed'
  | 'cancelled';

export interface GroupSummary {
  status: GroupStatus;
  filesTotal: number;
  filesDone: number;
  filesFailed: number;
  bytesTransferred: number;
  totalBytes: number;
  speedBps: number;
}

/** Aggregates the files of a folder transfer into a single drawer row. */
export function summarizeGroup(
  group: Pick<TransferGroup, 'phase'> & { paused?: boolean },
  children: Pick<TransferItem, 'status' | 'bytesTransferred' | 'totalBytes' | 'speedBps'>[]
): GroupSummary {
  const count = (s: TransferItem['status']) => children.filter((c) => c.status === s).length;
  const filesDone = count('completed');
  const filesFailed = count('failed');
  const summary: Omit<GroupSummary, 'status'> = {
    filesTotal: children.length,
    filesDone,
    filesFailed,
    bytesTransferred: children.reduce(
      (acc, c) => acc + (c.status === 'completed' ? Math.max(c.bytesTransferred, c.totalBytes) : c.bytesTransferred),
      0
    ),
    totalBytes: children.reduce((acc, c) => acc + c.totalBytes, 0),
    speedBps: children.filter((c) => c.status === 'transferring').reduce((acc, c) => acc + c.speedBps, 0),
  };

  let status: GroupStatus;
  if (group.phase === 'scanning') status = 'scanning';
  else if (group.phase === 'failed') status = 'failed';
  else if (group.phase === 'cancelled') status = 'cancelled';
  else if (count('transferring') > 0) status = 'transferring';
  else if (count('paused') > 0 || (group.paused && count('queued') > 0)) status = 'paused';
  else if (count('queued') > 0) status = 'queued';
  else if (count('cancelled') > 0) status = 'cancelled';
  else if (filesFailed > 0) status = 'failed';
  else status = 'completed';

  return { ...summary, status };
}

/** True once nothing in the group is running or waiting (safe to clear from the drawer). */
export function isGroupSettled(
  group: Pick<TransferGroup, 'phase'>,
  children: Pick<TransferItem, 'status' | 'inFlight'>[]
): boolean {
  if (group.phase === 'scanning') return false;
  return children.every((c) => isFinishedStatus(c.status) && !c.inFlight);
}

/**
 * Which listing shows the destination of a finished transfer, if it is on screen: the remote
 * one only while its profile is still active, the local one only in dual-pane mode.
 */
export function listingToRefresh(
  direction: TransferItem['direction'],
  profileId: string | null | undefined,
  view: { activeProfileId: string; isDualPane: boolean }
): 'remote' | 'local' | null {
  if (direction === 'upload') return view.activeProfileId === profileId ? 'remote' : null;
  return view.isDualPane ? 'local' : null;
}

/** Whether a folder transfer must go through the conflict planner before being enqueued. */
export function needsConflictPlanning(direction: TransferItem['direction'], destExists: boolean): boolean {
  // An existing folder can hold conflicting files. A download into a new folder can still
  // collide with itself: remote names differing only by case land on the same local file.
  return destExists || direction === 'download';
}

/** Translatable label of the collapsed transfer indicator (key in the `transfers` namespace). */
export interface CollapsedIndicatorLabel {
  key: 'indicator.running' | 'indicator.scanning';
  params: { count: number };
}

/** Main label of the collapsed transfer indicator. */
export function collapsedIndicatorLabel(running: number, queued: number, scanning: number): CollapsedIndicatorLabel {
  // Only folder scans in progress: "0 transfers in progress" would look like an idle queue.
  if (running === 0 && queued === 0 && scanning > 0) {
    return { key: 'indicator.scanning', params: { count: scanning } };
  }
  return { key: 'indicator.running', params: { count: running } };
}

type SettledTransfer = Pick<TransferItem, 'id' | 'groupId' | 'status'>;

/**
 * Whether the listing should be refreshed once `tx` has settled (`tx.status` is final).
 * `transfers` is the queue after that update.
 */
export function shouldRefreshAfterSettle(tx: SettledTransfer, transfers: SettledTransfer[]): boolean {
  if (tx.groupId === undefined) return tx.status === 'completed';
  // Inside a folder transfer, refresh once when its last file settles (whatever its outcome)
  // rather than per file, provided at least one file of the folder made it.
  const siblings = transfers.filter((t) => t.groupId === tx.groupId && t.id !== tx.id);
  if (siblings.some((t) => !isFinishedStatus(t.status))) return false;
  return tx.status === 'completed' || siblings.some((t) => t.status === 'completed');
}

const lastSegment =(relative: string) => relative.substring(relative.lastIndexOf('/') + 1);

/**
 * Destination of the folder itself (`destDir/name`), or `null` when `name` is not a plain
 * folder name.
 */
export function folderDestination(
  direction: TransferItem['direction'],
  destDir: string,
  name: string
): string | null {
  const remoteDest = direction === 'upload';
  // Names can come from the server (e.g. an S3 prefix `../`): `..` or a separator would make
  // the transfer write outside `destDir`. Backslash is a separator on Windows destinations.
  const unsafe =
    name === '' || name === '.' || name === '..' || name.includes('/') || (!remoteDest && name.includes('\\'));
  if (unsafe) return null;
  return joinPath(destDir, localDestinationName(direction, destDir, name), remoteDest);
}

/**
 * Rewrites the local destination of a download so its file name is valid on the local system
 * (see `localDestinationName`). Other requests are returned unchanged.
 */
export function withSafeLocalDestination<T extends TransferRequest>(request: T): T {
  if (request.direction !== 'download') return request;
  const { dir, name } = splitPath(request.localPath);
  const safeName = localDestinationName('download', dir, name);
  return safeName === name ? request : { ...request, localPath: joinPath(dir, safeName) };
}

/**
 * Local path of a remote file downloaded into `destDir`. The full remote name is converted
 * before joining: on Windows a `\` in it must become part of the name, not a separator.
 */
export function localDownloadTarget(destDir: string, name: string): string {
  return joinPath(destDir, localDestinationName('download', destDir, name));
}

/**
 * Name a remote entry takes in the local directory `destDir`: unchanged except below a Windows
 * directory, where names invalid on Windows are rewritten (see `toWindowsSafeName`).
 */
export function localDestinationName(direction: TransferItem['direction'], destDir: string, name: string): string {
  return direction === 'download' && isWindowsLocalPath(destDir) ? toWindowsSafeName(name) : name;
}

/**
 * Walk entries that are a file and a directory at the same destination path. S3 allows a key
 * `index` next to keys under `index/`; such a folder cannot be reproduced, so it is rejected
 * before anything is created. Downloads compare case-insensitively (local disks, see NameSet)
 * and, below a Windows `destRoot`, after the same name conversion as `planFolderTransfer`
 * (a remote folder `a:b` and a file `a_b` both become `a_b`).
 */
export function findFileDirCollisions(
  direction: TransferItem['direction'],
  entries: WalkEntry[],
  destRoot = ''
): string[] {
  const windowsDownload = direction === 'download' && isWindowsLocalPath(destRoot);
  const norm = (p: string) => {
    if (direction !== 'download') return p;
    const local = windowsDownload ? p.split('/').map(toWindowsSafeName).join('/') : p;
    return local.toLowerCase();
  };
  const dirs = new Set(entries.filter((e) => e.is_dir).map((e) => norm(e.relative_path)));
  return entries.filter((e) => !e.is_dir && dirs.has(norm(e.relative_path))).map((e) => e.relative_path);
}

/**
 * Builds the per-file transfer requests and the directories to create for a folder transfer.
 * `sourceRoot` / `destRoot` are the folder itself on each side; walk entries are relative to
 * `sourceRoot`. Remote paths always use `/`, local ones keep their platform style.
 */
export function planFolderTransfer(
  direction: TransferItem['direction'],
  sourceRoot: string,
  destRoot: string,
  entries: WalkEntry[],
  groupId: string
): { dirsToCreate: string[]; requests: (TransferRequest & { groupId: string; totalBytes: number })[] } {
  const remoteDest = direction === 'upload';
  const join = (root: string, relative: string, remote: boolean) => {
    if (remote) return joinPath(root, relative, true);
    // Walk entries use `/`. Below a Windows root, and notably an extended-length `\\?\` one
    // where `/` is not a separator, every segment must be joined with `\`.
    const windowsRoot = isWindowsLocalPath(root);
    if (!windowsRoot) return joinPath(root, relative);
    // Downloaded remote names that are invalid on Windows are rewritten segment by segment;
    // local upload sources are real Windows names and stay untouched.
    const segments = relative.split('/');
    return joinPath(root, (direction === 'download' ? segments.map(toWindowsSafeName) : segments).join('\\'));
  };

  const dirsToCreate = [
    destRoot,
    ...entries
      .filter((e) => e.is_dir)
      .map((e) => e.relative_path)
      // Parents before children.
      .sort((a, b) => a.split('/').length - b.split('/').length)
      .map((rel) => join(destRoot, rel, remoteDest)),
  ];

  const requests = entries
    .filter((e) => !e.is_dir)
    .map((e) => {
      const src = join(sourceRoot, e.relative_path, !remoteDest);
      const dest = join(destRoot, e.relative_path, remoteDest);
      return {
        direction,
        localPath: remoteDest ? src : dest,
        remotePath: remoteDest ? dest : src,
        fileName: lastSegment(e.relative_path),
        groupId,
        totalBytes: e.size,
      };
    });

  return { dirsToCreate, requests };
}
