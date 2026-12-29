import { error as writeError, warn as writeWarning } from '@tauri-apps/plugin-log';
import { formatLogEntry } from './logFormat';

type Level = 'warn' | 'error';

/**
 * Writes to the log file only, for errors the webview already prints to its console.
 * A failure is ignored: reporting it would fail the same way.
 */
export function writeLog(level: Level, message: string, err?: unknown, componentStack?: string | null): void {
  if (typeof window === 'undefined' || !('__TAURI_INTERNALS__' in window)) return;
  const write = level === 'error' ? writeError : writeWarning;
  void write(formatLogEntry(message, err, componentStack)).catch(() => {});
}

/** Replaces `console.warn` and `console.error`, which are lost in an installed app. */
export const logger = {
  warn(message: string, err?: unknown): void {
    console.warn(message, err);
    writeLog('warn', message, err);
  },
  error(message: string, err?: unknown): void {
    console.error(message, err);
    writeLog('error', message, err);
  },
};
