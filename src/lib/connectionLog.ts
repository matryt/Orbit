/**
 * Connection-test log lines (`LogLine` in `src-tauri/src/connection_log.rs`).
 *
 * Kept free of i18next imports so it can be unit-tested with node:test; the translated
 * entry point is `formatLogLine` in `src/i18n/connectionLog.ts`.
 */
import type { BackendError } from './backendError';

export type LogLevel = 'info' | 'ok' | 'warn' | 'error' | 'hint';

/** Host of the connection chain a line refers to. */
export type ConnectionRole = 'target' | 'bastion';

export interface ConnectionLogLine {
  /** UTC time, `HH:MM:SS.mmm`. */
  time: string;
  level: LogLevel;
  role?: ConnectionRole;
  /** Translation key under `connection:logs`; absent on failure lines. */
  code?: string;
  params?: Record<string, string>;
  /** The failure reported by the line, translated like any backend error. */
  error?: BackendError;
}

export interface LogTranslator {
  /** Text of `connection:logs.<code>`, or null when the code has no translation. */
  log(code: string, params: Record<string, string>): string | null;
  role(role: ConnectionRole): string;
  error(err: BackendError): string;
}

/** UTC `HH:MM:SS.mmm`, the format of backend log times. */
export function logTime(date: Date = new Date()): string {
  return date.toISOString().slice(11, 23);
}

/** A log line produced by the frontend itself (form validation, unexpected failures). */
export function localLogLine(
  level: LogLevel,
  code: string,
  params?: Record<string, string>,
  date?: Date
): ConnectionLogLine {
  return { time: logTime(date), level, code, ...(params ? { params } : {}) };
}

/** Translated message of a line, without time or role. */
export function logLineMessage(line: ConnectionLogLine, translate: LogTranslator): string {
  if (line.error) return translate.error(line.error);
  if (!line.code) return '';
  const params = line.params ?? {};
  return translate.log(line.code, params) ?? [line.code, ...Object.values(params)].join(' ');
}

/** `[time] [Role] message`, as shown and copied from the log console. */
export function formatLogLine(line: ConnectionLogLine, translate: LogTranslator): string {
  const parts = [`[${line.time}]`];
  if (line.role) {
    const role = translate.role(line.role);
    parts.push(`[${role.charAt(0).toUpperCase()}${role.slice(1)}]`);
  }
  parts.push(logLineMessage(line, translate));
  return parts.join(' ');
}
