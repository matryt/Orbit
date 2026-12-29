/**
 * Text of the errors written to the log files.
 *
 * The backend masks everything it writes (`redact.rs`). What it cannot recognise is removed
 * here: the parameters of backend errors and the URLs of stack frames.
 */
import { errorCode, isBackendError } from './backendError.ts';
import { describeThrown } from './errorReport.ts';

/** Parameters that never hold user data. Keep in sync with `SAFE_PARAMS` in `redact.rs`. */
const SAFE_PARAMS = new Set([
  'algorithm', 'char', 'code', 'count', 'detail', 'limit', 'line', 'max', 'method', 'role',
  'status', 'type',
]);

const MAX_FRAMES = 15;

/** Source position at the end of a stack line, without the directory nor the query of the URL. */
const POSITION = /([\w.-]+\.(?:[mc]?js|[jt]sx?))(?:\?[^:\s]*)?:(\d+:\d+)\)?$/;

function maskParams(message: string, params: Record<string, string> = {}): string {
  return Object.entries(params)
    .filter(([key, value]) => !SAFE_PARAMS.has(key) && String(value).length > 1)
    .map(([, value]) => String(value))
    .sort((a, b) => b.length - a.length)
    .reduce((text, value) => text.split(value).join('<masked>'), message);
}

/** `function (file:line:column)` for each frame of a V8 or WebKit stack; other lines are dropped. */
export function stackFrames(stack: string): string[] {
  const frames: string[] = [];
  for (const line of stack.split('\n')) {
    const position = POSITION.exec(line.trim());
    if (!position) continue;
    const caller = /^(?:at\s+)?(?:async\s+)?([\w$.<>]+)(?:@|\s+\()/.exec(line.trim())?.[1];
    const name = caller?.split('.').pop() || 'anonymous';
    frames.push(`${name} (${position[1]}:${position[2]})`);
    if (frames.length === MAX_FRAMES) break;
  }
  return frames;
}

function describe(err: unknown): string {
  if (isBackendError(err)) {
    const code = errorCode(err);
    return `${err.type}${code ? ` code=${code}` : ''} ${maskParams(err.message, err.params)}`;
  }
  if (err instanceof Error) {
    return [`${err.name}: ${err.message}`, ...stackFrames(err.stack ?? '')].join('\n');
  }
  return describeThrown(err);
}

/** Never throws: it runs while handling another error. */
export function formatLogEntry(message: string, err?: unknown, componentStack?: string | null): string {
  try {
    const text = err === undefined ? message : `${message} ${describe(err)}`;
    const components = componentStack ? stackFrames(componentStack) : [];
    return components.length > 0 ? `${text}\nComponents:\n${components.join('\n')}` : text;
  } catch {
    return message;
  }
}
