import type { TransferItem } from '../types';
import { destinationKey, holdsDestination, isFinishedStatus } from './transferQueue.ts';

/** Files of a folder transfer that are not finished yet, and those that made it. */
export interface FolderCounts {
  unfinished: number;
  completed: number;
}

/**
 * Exact state of the transfers, ahead of the list published in the store.
 *
 * Small files settle faster than the interface can draw them. Their updates land here at once,
 * so the next file starts without waiting, and are published together in a single list.
 * Everything needed per file is kept up to date incrementally: nothing walks the whole list.
 */
export class LiveTransfers {
  private list: TransferItem[] = [];
  private items = new Map<string, TransferItem>();
  private changed = new Set<string>();
  /** Queued transfers, in the order they start. */
  private queued = new Map<string, TransferItem>();
  private occupiedSlots = 0;
  private occupiedByProfile = new Map<string, number>();
  /** Number of transfers holding each destination (see `holdsDestination`). */
  private held = new Map<string, number>();
  private folders = new Map<string, FolderCounts>();

  constructor(list: TransferItem[] = []) {
    this.sync(list);
  }

  /**
   * Adopts the published list when it was replaced by something else than `publish` (files added,
   * cancelled, cleared...). Pending updates must be published before replacing it.
   */
  sync(list: TransferItem[]): void {
    if (list === this.list) return;
    this.list = list;
    this.items.clear();
    this.changed.clear();
    this.queued.clear();
    this.occupiedSlots = 0;
    this.occupiedByProfile.clear();
    this.held.clear();
    this.folders.clear();
    // The list is ordered newest first and the oldest transfer starts first.
    for (let i = list.length - 1; i >= 0; i--) {
      this.items.set(list[i].id, list[i]);
      this.count(list[i], 1);
    }
  }

  get(id: string): TransferItem | undefined {
    return this.items.get(id);
  }

  /** Updates one transfer; returns whether it changed. Must not put it back in the queue. */
  update(id: string, change: (tx: TransferItem) => TransferItem): boolean {
    const current = this.items.get(id);
    if (!current) return false;
    const next = change(current);
    if (next === current) return false;
    this.count(current, -1);
    this.items.set(id, next);
    this.changed.add(id);
    this.count(next, 1);
    return true;
  }

  /**
   * Marks as running and returns the queued transfers that can start, in FIFO order.
   * A transfer whose destination is held by another one (active, or cancelled but still stopping
   * on the backend) waits for it: there is never more than one writer per destination.
   * `profileLimit` gives a lower limit for the transfers of some connections.
   */
  start(
    maxConcurrent: number,
    pausedGroupIds?: Set<string>,
    profileLimit: (profileId: string) => number = () => Infinity
  ): TransferItem[] {
    const started: TransferItem[] = [];
    if (this.occupiedSlots >= maxConcurrent) return started;
    for (const tx of this.queued.values()) {
      if (pausedGroupIds && tx.groupId && pausedGroupIds.has(tx.groupId)) continue;
      if (this.held.has(destinationKey(tx))) continue;
      const profileId = tx.profileId ?? '';
      if ((this.occupiedByProfile.get(profileId) ?? 0) >= profileLimit(profileId)) continue;
      this.update(tx.id, (t) => ({ ...t, status: 'transferring', inFlight: true }));
      started.push(this.items.get(tx.id)!);
      if (this.occupiedSlots >= maxConcurrent) break;
    }
    return started;
  }

  folderCounts(groupId: string): FolderCounts {
    return this.folders.get(groupId) ?? { unfinished: 0, completed: 0 };
  }

  /** Nothing runs, nor is still stopping on the backend. */
  get isIdle(): boolean {
    return this.held.size === 0;
  }

  /** The list with every pending update, or `null` when there is none. */
  publish(): TransferItem[] | null {
    if (this.changed.size === 0) return null;
    this.list = this.list.map((tx) => (this.changed.has(tx.id) ? this.items.get(tx.id)! : tx));
    this.changed.clear();
    return this.list;
  }

  /** Adds (`1`) or removes (`-1`) a transfer from the running totals. */
  private count(tx: TransferItem, sign: 1 | -1): void {
    if (tx.status === 'queued') {
      if (sign === 1) this.queued.set(tx.id, tx);
      else this.queued.delete(tx.id);
    }
    // A paused transfer keeps its slot: on the Rust side it still holds its resources (SFTP
    // handle, S3 stream), and resuming it must never exceed the limit. So does a cancelled one
    // until the backend has stopped it.
    if (holdsDestination(tx)) {
      this.occupiedSlots += sign;
      const profileId = tx.profileId ?? '';
      this.occupiedByProfile.set(profileId, (this.occupiedByProfile.get(profileId) ?? 0) + sign);
      const key = destinationKey(tx);
      const holders = (this.held.get(key) ?? 0) + sign;
      if (holders > 0) this.held.set(key, holders);
      else this.held.delete(key);
    }
    if (tx.groupId) {
      const counts = this.folders.get(tx.groupId) ?? { unfinished: 0, completed: 0 };
      if (!isFinishedStatus(tx.status)) counts.unfinished += sign;
      if (tx.status === 'completed') counts.completed += sign;
      this.folders.set(tx.groupId, counts);
    }
  }
}
