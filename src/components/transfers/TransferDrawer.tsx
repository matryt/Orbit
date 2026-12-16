import React from 'react';
import { useTranslation } from 'react-i18next';
import { useOrbitStore } from '../../store/useOrbitStore';
import { formatBytes } from '../../lib/utils';
import { collapsedIndicatorLabel, isGroupSettled, summarizeGroup } from '../../lib/transferGroups';
import { canRetry } from '../../lib/transferQueue';
import type { TransferGroup, TransferItem } from '../../types';
import { HistoryPanel } from './HistoryPanel';
import {
  ArrowUpRight,
  ArrowDownLeft,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Pause,
  Play,
  Square,
  Cloud,
  Server,
  Trash2,
  AlertTriangle,
  Folder,
  Loader2,
  RotateCw,
} from 'lucide-react';

const GroupRow: React.FC<{
  group: TransferGroup;
  files: TransferItem[];
  onCancel: () => void;
  onPause: () => void;
  onResume: () => void;
  onRetry: () => void;
}> = ({
  group,
  files,
  onCancel,
  onPause,
  onResume,
  onRetry,
}) => {
  const { t } = useTranslation('transfers');
  const [showFailures, setShowFailures] = React.useState(false);
  const s = summarizeGroup(group, files);
  const failedFiles = s.filesFailed > 0 ? files.filter((f) => f.status === 'failed') : [];
  const progress =
    s.totalBytes > 0
      ? Math.min(100, Math.round((s.bytesTransferred / s.totalBytes) * 100))
      : s.status === 'completed'
      ? 100
      : 0;
  const canCancel = s.status === 'scanning' || s.status === 'queued' || s.status === 'transferring' || s.status === 'paused';
  const retryable = group.phase === 'ready' && files.some(canRetry);
  const reconnecting = files.some((f) => f.reconnecting && f.status === 'transferring');

  return (
    <div className="p-2.5 rounded bg-surface-muted/50 border border-border-subtle flex flex-col gap-2 text-xs">
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-2 min-w-0 flex-1">
          {group.direction === 'upload' ? (
            <ArrowUpRight className="w-3.5 h-3.5 text-amber-500 dark:text-amber-400 flex-shrink-0" />
          ) : (
            <ArrowDownLeft className="w-3.5 h-3.5 text-sky-500 dark:text-sky-400 flex-shrink-0" />
          )}
          <Folder className="w-3.5 h-3.5 text-fg-muted flex-shrink-0" />
          <span className="font-medium text-fg-secondary truncate">{group.name}</span>
          {group.serverName && (
            <span className="flex items-center gap-1 text-[10px] px-1.5 py-0.5 rounded font-mono text-fg-muted bg-fill-subtle border border-border-subtle flex-shrink-0">
              {group.serverType === 's3' ? (
                <Cloud className="w-3 h-3 text-amber-500 dark:text-amber-400/80" />
              ) : (
                <Server className="w-3 h-3 text-sky-500 dark:text-sky-400/80" />
              )}
              <span>{group.serverName}</span>
            </span>
          )}
        </div>

        <div className="flex items-center gap-2 flex-shrink-0">
          <div className="font-mono text-[11px] text-fg-muted">
            {s.status === 'scanning' && (
              <span className="flex items-center gap-1">
                <Loader2 className="w-3 h-3 animate-spin" /> {t('group.scanning')}
              </span>
            )}
            {s.status === 'completed' && (
              <span className="flex items-center gap-1 text-emerald-600 dark:text-emerald-400">
                <CheckCircle2 className="w-3 h-3" /> {t('group.completed', { count: s.filesTotal })}
              </span>
            )}
            {s.status === 'failed' && (
              <span className="flex items-center gap-1 text-red-600 dark:text-red-400 font-medium" title={group.error}>
                <AlertTriangle className="w-3 h-3 flex-shrink-0" />
                <span className="truncate max-w-[220px]">
                  {group.error
                    ? t('status.failedWithError', { error: group.error })
                    : t('group.failedCount', { count: s.filesFailed, total: s.filesTotal })}
                </span>
              </span>
            )}
            {s.status === 'cancelled' && <span className="text-fg-subtle line-through">{t('status.cancelled')}</span>}
            {(s.status === 'transferring' || s.status === 'queued' || s.status === 'paused') && (
              <span className="flex items-center gap-1.5">
                {reconnecting && (
                  <>
                    <span className="flex items-center gap-1 text-amber-600 dark:text-amber-400">
                      <Loader2 className="w-3 h-3 animate-spin" /> {t('status.reconnecting')}
                    </span>
                    <span className="text-fg-subtle">•</span>
                  </>
                )}
                <span>{t('group.progress', { done: s.filesDone, count: s.filesTotal })}</span>
                <span className="text-fg-subtle">•</span>
                <span>{formatBytes(s.bytesTransferred)} / {formatBytes(s.totalBytes)}</span>
                <span className="text-fg-subtle">•</span>
                <span className="text-fg font-semibold">{progress}%</span>
              </span>
            )}
          </div>

          <div className="flex items-center gap-1 border-l border-border-subtle pl-2">
            {(s.status === 'transferring' || (s.status === 'queued' && !group.paused)) && (
              <button
                onClick={onPause}
                className="p-1 rounded hover:bg-amber-500/20 text-fg-muted hover:text-amber-600 dark:hover:text-amber-300 transition-colors"
                title={t('group.pause')}
              >
                <Pause className="w-3 h-3" />
              </button>
            )}
            {(s.status === 'paused' || group.paused) && (
              <button
                onClick={onResume}
                className="p-1 rounded hover:bg-emerald-500/20 text-fg-muted hover:text-emerald-600 dark:hover:text-emerald-300 transition-colors"
                title={t('group.resume')}
              >
                <Play className="w-3 h-3" />
              </button>
            )}
            {retryable && (
              <button
                onClick={onRetry}
                className="p-1 rounded hover:bg-indigo-500/20 text-fg-muted hover:text-indigo-600 dark:hover:text-indigo-300 transition-colors"
                title={t('group.retry')}
              >
                <RotateCw className="w-3 h-3" />
              </button>
            )}
            {canCancel && (
              <button
                onClick={onCancel}
                className="p-1 rounded hover:bg-red-500/20 text-fg-muted hover:text-red-600 dark:hover:text-red-400 transition-colors"
                title={t('group.cancel')}
              >
                <Square className="w-3 h-3" />
              </button>
            )}
          </div>
        </div>
      </div>

      <div className="w-full bg-surface-inset h-1.5 rounded-full overflow-hidden">
        <div
          className={`h-full transition-all duration-300 ${
            s.status === 'completed'
              ? 'bg-emerald-500'
              : s.status === 'failed'
              ? 'bg-red-500'
              : s.status === 'cancelled' || s.status === 'scanning'
              ? 'bg-zinc-400 dark:bg-zinc-600'
              : 'bg-indigo-500'
          }`}
          style={{ width: `${progress}%` }}
        />
      </div>

      {failedFiles.length > 0 && (
        <div className="flex flex-col gap-1">
          <button
            onClick={() => setShowFailures((v) => !v)}
            className="self-start flex items-center gap-1 text-[11px] text-red-600 dark:text-red-400/90 hover:text-red-700 dark:hover:text-red-300 transition-colors"
          >
            {showFailures ? <ChevronDown className="w-3 h-3" /> : <ChevronRight className="w-3 h-3" />}
            {t('group.failedFiles', { count: failedFiles.length })}
          </button>
          {showFailures && (
            <ul className="max-h-24 overflow-y-auto pl-4 space-y-0.5 font-mono text-[11px]">
              {failedFiles.map((f) => (
                <li
                  key={f.id}
                  className="truncate text-fg-muted"
                  title={`${f.direction === 'upload' ? f.localPath : f.remotePath}${f.error ? `\n${f.error}` : ''}`}
                >
                  <span className="text-fg-secondary">{f.fileName}</span>
                  {f.error && (
                    <span className="text-red-600 dark:text-red-400/80">{t('group.failureDetail', { error: f.error })}</span>
                  )}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </div>
  );
};

export const TransferDrawer: React.FC = () => {
  const {
    transfers,
    isTransferDrawerOpen,
    setTransferDrawerOpen,
    pauseTransfer,
    resumeTransfer,
    cancelTransfer,
    retryTransfer,
    clearCompletedTransfers,
    transferGroups,
    pauseTransferGroup,
    resumeTransferGroup,
    cancelTransferGroup,
    retryTransferGroup,
  } = useOrbitStore();
  const { t } = useTranslation('transfers');
  const { t: tHistory } = useTranslation('history');
  const tab = useOrbitStore((s) => s.transferDrawerTab);
  const setTab = useOrbitStore((s) => s.setTransferDrawerTab);

  if (!isTransferDrawerOpen && transfers.length === 0 && transferGroups.length === 0) return null;

  // Indexed once per render: every progress event re-renders the drawer.
  const childrenByGroup = new Map<string, TransferItem[]>();
  for (const tx of transfers) {
    if (!tx.groupId) continue;
    const list = childrenByGroup.get(tx.groupId);
    if (list) list.push(tx);
    else childrenByGroup.set(tx.groupId, [tx]);
  }
  const noChildren: TransferItem[] = [];
  const childrenOf = (groupId: string) => childrenByGroup.get(groupId) ?? noChildren;
  const scanningCount = transferGroups.filter((g) => g.phase === 'scanning').length;

  const runningTransfers = transfers.filter((tx) => tx.status === 'transferring');
  const pendingTransfers = transfers.filter(
    (tx) => tx.status === 'transferring' || tx.status === 'queued' || tx.status === 'paused'
  );
  const queuedCount = transfers.filter((tx) => tx.status === 'queued').length;
  const totalSpeed = runningTransfers.reduce((acc, tx) => acc + tx.speedBps, 0);

  // Floating indicator when collapsed
  if (!isTransferDrawerOpen) {
    if (pendingTransfers.length === 0 && scanningCount === 0) return null;
    const firstActive = pendingTransfers[0] ?? transferGroups.find((g) => g.phase === 'scanning');
    const label = collapsedIndicatorLabel(runningTransfers.length, queuedCount, scanningCount);
    return (
      <div
        onClick={() => setTransferDrawerOpen(true)}
        className="fixed bottom-3 right-6 z-40 bg-surface-elevated border border-border-light shadow-xl rounded-lg px-4 py-2.5 flex items-center gap-3 cursor-pointer hover:bg-surface-hover transition-all"
      >
        <span className="w-2 h-2 rounded-full bg-emerald-500 dark:bg-emerald-400 animate-ping" />
        <div className="text-xs">
          <div className="flex items-center gap-2">
            <span className="font-semibold text-fg">
              {t(label.key, label.params)}
              {queuedCount > 0 && (
                <span className="text-fg-muted font-normal"> · {t('drawer.queued', { count: queuedCount })}</span>
              )}
            </span>
            {firstActive?.serverName && (
              <span className="text-[10px] text-fg-muted bg-fill-subtle border border-border-subtle px-1.5 py-0.2 rounded font-mono truncate max-w-[140px]">
                {firstActive.serverName}
              </span>
            )}
          </div>
          {runningTransfers.length > 0 && (
            <span className="text-fg-muted font-mono text-[11px]">
              {formatBytes(totalSpeed)}/s
            </span>
          )}
        </div>
      </div>
    );
  }

  const hasFinishedTransfers =
    transfers.some((tx) => !tx.groupId && (tx.status === 'completed' || tx.status === 'cancelled' || tx.status === 'failed')) ||
    transferGroups.some((g) => isGroupSettled(g, childrenOf(g.id)));

  return (
    <div className="border-t border-border-subtle bg-surface/95 backdrop-blur-xl flex flex-col z-30 shadow-2xl transition-all max-h-64">
      {/* Drawer Header */}
      <div className="h-9 px-4 flex items-center justify-between border-b border-border-subtle bg-surface-muted/60 select-none">
        <div className="flex items-center gap-2.5">
          <div className="flex items-center gap-0.5" role="tablist">
            {(['transfers', 'history'] as const).map((value) => (
              <button
                key={value}
                type="button"
                role="tab"
                aria-selected={tab === value}
                onClick={() => setTab(value)}
                className={`px-2 py-0.5 rounded text-xs transition-colors ${
                  tab === value ? 'font-semibold text-fg bg-fill-subtle' : 'text-fg-muted hover:text-fg'
                }`}
              >
                {tHistory(`tabs.${value}`)}
              </button>
            ))}
          </div>
          {tab === 'transfers' && (
            <>
              <span className="text-[11px] font-mono text-fg-muted bg-fill-subtle border border-border-subtle px-2 py-0.5 rounded">
                {formatBytes(totalSpeed)}/s
              </span>
              {queuedCount > 0 && (
                <span className="text-[11px] text-fg-muted">{t('drawer.queued', { count: queuedCount })}</span>
              )}
            </>
          )}
        </div>

        <div className="flex items-center gap-2">
          {tab === 'transfers' && hasFinishedTransfers && (
            <button
              onClick={clearCompletedTransfers}
              className="flex items-center gap-1 text-[11px] text-fg-muted hover:text-fg px-2 py-0.5 rounded hover:bg-fill-subtle transition-colors"
              title={t('drawer.clearTitle')}
            >
              <Trash2 className="w-3 h-3" />
              <span>{t('drawer.clear')}</span>
            </button>
          )}
          <button
            onClick={() => setTransferDrawerOpen(false)}
            className="p-1 rounded hover:bg-fill-hover text-fg-muted hover:text-fg transition-colors"
            title={t('drawer.collapse')}
          >
            <ChevronDown className="w-3.5 h-3.5" />
          </button>
        </div>
      </div>

      {tab === 'history' ? (
        <div className="overflow-y-auto max-h-52">
          <HistoryPanel onRetried={() => setTab('transfers')} />
        </div>
      ) : (
        <div className="overflow-y-auto p-2 space-y-2 max-h-52">
          {transferGroups.map((group) => (
            <GroupRow
              key={group.id}
              group={group}
              files={childrenOf(group.id)}
              onCancel={() => cancelTransferGroup(group.id)}
              onPause={() => pauseTransferGroup(group.id)}
              onResume={() => resumeTransferGroup(group.id)}
              onRetry={() => retryTransferGroup(group.id)}
            />
          ))}
          {transfers.filter((tx) => !tx.groupId).map((tx) => {
            const progress = Math.min(100, Math.round((tx.bytesTransferred / (tx.totalBytes || 1)) * 100));

            return (
              <div
                key={tx.id}
                className="p-2.5 rounded bg-surface-muted/50 border border-border-subtle flex flex-col gap-2 text-xs"
              >
                {/* Top row: File info + Server Name badge */}
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2 min-w-0 flex-1">
                    {tx.direction === 'upload' ? (
                      <ArrowUpRight className="w-3.5 h-3.5 text-amber-500 dark:text-amber-400 flex-shrink-0" />
                    ) : (
                      <ArrowDownLeft className="w-3.5 h-3.5 text-sky-500 dark:text-sky-400 flex-shrink-0" />
                    )}
                    <span className="font-medium text-fg-secondary truncate">{tx.fileName}</span>

                    {/* Server Badge */}
                    {tx.serverName && (
                      <span className="flex items-center gap-1 text-[10px] px-1.5 py-0.5 rounded font-mono text-fg-muted bg-fill-subtle border border-border-subtle flex-shrink-0">
                        {tx.serverType === 's3' ? (
                          <Cloud className="w-3 h-3 text-amber-500 dark:text-amber-400/80" />
                        ) : (
                          <Server className="w-3 h-3 text-sky-500 dark:text-sky-400/80" />
                        )}
                        <span>{tx.serverName}</span>
                      </span>
                    )}
                  </div>

                  {/* Status / Metric + Control Buttons */}
                  <div className="flex items-center gap-2 flex-shrink-0">
                    <div className="font-mono text-[11px] text-fg-muted">
                      {tx.status === 'completed' && (
                        <span className="flex items-center gap-1 text-emerald-600 dark:text-emerald-400">
                          <CheckCircle2 className="w-3 h-3" /> {t('status.completed')}
                        </span>
                      )}
                      {tx.status === 'failed' && (
                        <span
                          className="flex items-center gap-1 text-red-600 dark:text-red-400 font-medium"
                          title={tx.error}
                        >
                          <AlertTriangle className="w-3 h-3 flex-shrink-0" />
                          <span className="truncate max-w-[200px]">
                            {tx.error ? t('status.failedWithError', { error: tx.error }) : t('status.failed')}
                          </span>
                        </span>
                      )}
                      {tx.status === 'paused' && (
                        <span className="text-amber-600 dark:text-amber-400 font-medium">{t('status.paused')}</span>
                      )}
                      {tx.status === 'cancelled' && (
                        <span className="text-fg-subtle line-through">{t('status.cancelled')}</span>
                      )}
                      {tx.status === 'queued' && (
                        <span className="text-fg-muted">{t('status.queued')}</span>
                      )}
                      {tx.status === 'transferring' && tx.reconnecting && (
                        <span
                          className="flex items-center gap-1 text-amber-600 dark:text-amber-400"
                          title={t('status.reconnectingTitle')}
                        >
                          <Loader2 className="w-3 h-3 animate-spin" />
                          <span>{t('status.reconnecting')} · {progress}%</span>
                        </span>
                      )}
                      {tx.status === 'transferring' && !tx.reconnecting && (
                        <span className="flex items-center gap-1.5">
                          <span>{formatBytes(tx.bytesTransferred)} / {formatBytes(tx.totalBytes)}</span>
                          <span className="text-fg-subtle">•</span>
                          <span className="text-fg font-semibold">{progress}%</span>
                        </span>
                      )}
                    </div>

                    {/* Transfer Controls: Pause, Resume, Stop */}
                    <div className="flex items-center gap-1 border-l border-border-subtle pl-2">
                      {tx.status === 'transferring' && (
                        <button
                          onClick={() => pauseTransfer(tx.id)}
                          className="p-1 rounded hover:bg-amber-500/20 text-fg-muted hover:text-amber-600 dark:hover:text-amber-300 transition-colors"
                          title={t('item.pause')}
                        >
                          <Pause className="w-3 h-3" />
                        </button>
                      )}

                      {tx.status === 'paused' && (
                        <button
                          onClick={() => resumeTransfer(tx.id)}
                          className="p-1 rounded hover:bg-emerald-500/20 text-fg-muted hover:text-emerald-600 dark:hover:text-emerald-300 transition-colors"
                          title={t('item.resume')}
                        >
                          <Play className="w-3 h-3" />
                        </button>
                      )}

                      {canRetry(tx) && (
                        <button
                          onClick={() => retryTransfer(tx.id)}
                          className="p-1 rounded hover:bg-indigo-500/20 text-fg-muted hover:text-indigo-600 dark:hover:text-indigo-300 transition-colors"
                          title={t('item.retry')}
                        >
                          <RotateCw className="w-3 h-3" />
                        </button>
                      )}

                      {(tx.status === 'transferring' || tx.status === 'paused' || tx.status === 'queued') && (
                        <button
                          onClick={() => cancelTransfer(tx.id)}
                          className="p-1 rounded hover:bg-red-500/20 text-fg-muted hover:text-red-600 dark:hover:text-red-400 transition-colors"
                          title={t('item.cancel')}
                        >
                          <Square className="w-3 h-3" />
                        </button>
                      )}
                    </div>
                  </div>
                </div>

                {/* Progress Bar */}
                <div className="w-full bg-surface-inset h-1.5 rounded-full overflow-hidden">
                  <div
                    className={`h-full transition-all duration-300 ${
                      tx.status === 'completed'
                        ? 'bg-emerald-500'
                        : tx.status === 'failed'
                        ? 'bg-red-500'
                        : tx.status === 'paused'
                        ? 'bg-amber-500'
                        : tx.status === 'cancelled' || tx.status === 'queued'
                        ? 'bg-zinc-400 dark:bg-zinc-600'
                        : 'bg-indigo-500'
                    }`}
                    style={{ width: `${progress}%` }}
                  />
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
};
