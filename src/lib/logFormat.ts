/**
 * Text of the errors written to the log files.
 *
 * The backend masks everything it writes (`redact.rs`). What it cannot recognise is removed
 * here: the parameters of backend errors and the URLs of stack frames.
 */
import { type BackendMessage, errorCode, isBackendError } from './backendError.ts';
import { describeThrown } from './errorReport.ts';

/** Parameters that never hold user data. Keep in sync with `SAFE_PARAMS` in `redact.rs`. */
const SAFE_PARAMS = new Set([
  'algorithm', 'char', 'code', 'count', 'detail', 'limit', 'line', 'max', 'method', 'role',
  'status', 'type',
]);

const MAX_FRAMES = 15;
const MAX_LINE_LENGTH = 1000;

/** Source position at the end of a stack line, without the directory nor the query of the URL. */
const POSITION = /([\w.-]+\.(?:[mc]?js|[jt]sx?))(?:\?[^:\s]*)?:(\d+:\d+)\)?$/;

/** The message includes the one of its cause, whose parameters are only listed there. */
function allParams(err: BackendMessage): [string, string][] {
  return [...Object.entries(err.params ?? {}), ...(err.cause ? allParams(err.cause) : [])];
}

function maskParams(err: BackendMessage): string {
  return allParams(err)
    .filter(([key, value]) => !SAFE_PARAMS.has(key) && String(value).length > 1)
    .map(([, value]) => String(value))
    .sort((a, b) => b.length - a.length)
    .reduce((text, value) => text.split(value).join('<masked>'), err.message);
}

/**
 * `function (file:line:column)` for each frame of a V8 or WebKit stack; other lines are dropped.
 * `keepNames` keeps the frames without a position as a bare name, which React emits for some
 * components. Not for error stacks: a line of the message could pass for one.
 */
export function stackFrames(stack: string, keepNames = false): string[] {
  const frames: string[] = [];
  for (const rawLine of stack.split('\n')) {
    // Matching takes quadratic time on a long word: such a line is not a frame anyway.
    if (rawLine.length > MAX_LINE_LENGTH) continue;
    const line = rawLine.trim();
    const position = POSITION.exec(line);
    const caller = /^(?:at\s+)?(?:async\s+)?([\w$.<>]+)(?:@|\s+\()/.exec(line)?.[1];
    const name = caller?.split('.').pop();
    if (position) frames.push(`${name || 'anonymous'} (${position[1]}:${position[2]})`);
    else if (keepNames && name) frames.push(name);
    if (frames.length === MAX_FRAMES) break;
  }
  return frames;
}

function describe(err: unknown): string {
  if (isBackendError(err)) {
    const code = errorCode(err);
    return `${err.type}${code ? ` code=${code}` : ''} ${maskParams(err)}`;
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
    const components = componentStack ? stackFrames(componentStack, true) : [];
    return components.length > 0 ? `${text}\nComponents:\n${components.join('\n')}` : text;
  } catch {
    return message;
  }
}
