/**
 * Errors returned by Tauri commands (`AppError` serialized as `{ type, message, code, params?, cause? }`).
 *
 * Kept free of i18next imports so it can be unit-tested with node:test; the translated
 * entry point is `errorMessage` in `src/i18n/errors.ts`.
 */

/** Coded message of the backend (`ErrorDetail`): a warning, a status note or an error's content. */
export interface BackendMessage {
  /** Technical text in English, shown when the code has no translation. */
  message: string;
  /** Translation key under the `errors` namespace, e.g. 'auth.password_rejected'. */
  code?: string;
  params?: Record<string, string>;
  /** Underlying error: its translation replaces the `detail` parameter. */
  cause?: BackendMessage;
}

export interface BackendError extends BackendMessage {
  /** `AppError` variant, e.g. 'PermissionDenied', 'Cancelled', 'Sftp'. */
  type: string;
}

/** Codes that mean the user (or a disconnect) stopped the operation: no error to show. */
const CANCEL_CODES = new Set(['ssh.host_key_rejected']);

export function isBackendError(err: unknown): err is BackendError {
  return (
    typeof err === 'object' &&
    err !== null &&
    typeof (err as { type?: unknown }).type === 'string' &&
    typeof (err as { message?: unknown }).message === 'string'
  );
}

export function errorType(err: unknown): string | undefined {
  if (typeof err !== 'object' || err === null) return undefined;
  const type = (err as { type?: unknown }).type;
  return typeof type === 'string' ? type : undefined;
}

export function errorCode(err: unknown): string | undefined {
  if (typeof err !== 'object' || err === null) return undefined;
  const code = (err as { code?: unknown }).code;
  return typeof code === 'string' ? code : undefined;
}

/** Untranslated text of any thrown value. */
export function rawErrorMessage(err: unknown): string {
  if (err === null || err === undefined) return '';
  if (typeof err === 'string') return err;
  if (err instanceof Error) return err.message;
  if (typeof err === 'object' && 'message' in err) {
    return String((err as { message: unknown }).message ?? '');
  }
  try {
    return JSON.stringify(err);
  } catch {
    return String(err);
  }
}

/** Returns the translated message for a code, or null when it has no translation. */
export type ErrorTranslator = (code: string, params: Record<string, string>) => string | null;

/** User-facing text: the translated code when available, the raw message otherwise. */
export function describeError(err: unknown, translate?: ErrorTranslator, fallback = ''): string {
  const code = errorCode(err);
  if (code && translate) {
    const { params, cause } = err as Partial<BackendMessage>;
    const translated = translate(code, {
      ...params,
      ...(cause ? { detail: describeError(cause, translate) } : {}),
    });
    if (translated) return translated;
  }
  return rawErrorMessage(err) || fallback;
}

export function isCancelledError(err: unknown): boolean {
  if (errorType(err) === 'Cancelled') return true;
  const code = errorCode(err);
  return code !== undefined && CANCEL_CODES.has(code);
}

/**
 * Permission failures: typed by the backend, plus raw OS / server texts ("Permission denied",
 * EACCES) that reach the frontend through uncoded errors.
 */
export function isPermissionDeniedError(err: unknown): boolean {
  if (!err) return false;
  if (errorType(err) === 'PermissionDenied') return true;
  const msg = rawErrorMessage(err).toLowerCase();
  return msg.includes('permission denied') || msg.includes('eacces');
}
