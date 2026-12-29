/**
 * Technical details of UI crashes, copied by the user from the crash screens.
 *
 * Kept free of imports so it still works when the store or i18next is what crashed, and so it
 * can be unit-tested with node:test.
 */

export interface RecordedError {
  time: string;
  source: string;
  message: string;
}

/** Older errors are dropped: the last ones are the useful context of a crash. */
export const MAX_RECENT_ERRORS = 20;
const MAX_MESSAGE_LENGTH = 2000;

const recentErrors: RecordedError[] = [];
let appVersion = 'unknown';
let onRecorded: ((source: string, value: unknown) => void) | undefined;

/** Also hands every recorded error to `listener`, e.g. to write it to the log file. */
export function setErrorListener(listener: typeof onRecorded): void {
  onRecorded = listener;
}

export function setReportVersion(version: string): void {
  appVersion = version;
}

function truncate(text: string): string {
  return text.length > MAX_MESSAGE_LENGTH ? `${text.slice(0, MAX_MESSAGE_LENGTH)}…` : text;
}

/** Text of any thrown value. Never throws: it runs while handling another error. */
export function describeThrown(value: unknown): string {
  try {
    if (value instanceof Error) {
      const head = `${value.name}: ${value.message}`;
      // WebKit stacks do not start with the message, V8 ones do.
      if (!value.stack) return head;
      return value.stack.startsWith(head) ? value.stack : `${head}\n${value.stack}`;
    }
    if (typeof value === 'object' && value !== null) return JSON.stringify(value) ?? String(value);
    return String(value);
  } catch {
    return 'Unknown error';
  }
}

export function recordError(source: string, value: unknown, now: Date = new Date()): void {
  recentErrors.push({ time: now.toISOString(), source, message: truncate(describeThrown(value)) });
  if (recentErrors.length > MAX_RECENT_ERRORS) recentErrors.shift();
  onRecorded?.(source, value);
}

export function getRecentErrors(): readonly RecordedError[] {
  return recentErrors;
}

export function clearRecentErrors(): void {
  recentErrors.length = 0;
}

export interface CrashDetails {
  /** Part of the UI that crashed, e.g. 'sidebar'. */
  area: string;
  error: unknown;
  componentStack?: string | null;
}

export function formatErrorReport(
  { area, error, componentStack }: CrashDetails,
  userAgent: string = globalThis.navigator?.userAgent ?? 'unknown'
): string {
  const lines = [
    `Orbit ${appVersion}`,
    `System: ${userAgent}`,
    `Area: ${area}`,
    '',
    describeThrown(error),
  ];
  if (componentStack?.trim()) lines.push('', 'Component stack:', componentStack.trim());
  if (recentErrors.length > 0) {
    lines.push('', 'Recent errors:');
    for (const e of recentErrors) lines.push(`[${e.time}] ${e.source}: ${e.message}`);
  }
  return lines.join('\n');
}

/**
 * Records errors no error boundary can catch: event handlers, timers and rejected promises.
 * The webview already prints them to its console.
 */
export function installGlobalErrorHandlers(target: Window = window): void {
  target.addEventListener('error', (e) => recordError('window', e.error ?? e.message));
  target.addEventListener('unhandledrejection', (e) => recordError('promise', e.reason));
}
