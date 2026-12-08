import i18n from './index';
import { describeError } from '../lib/backendError';

function translateCode(code: string, params: Record<string, string>): string | null {
  const key = `errors:${code}`;
  // Dynamic key: codes come from the backend, so they cannot be checked by the key types.
  return i18n.exists(key) ? (i18n.t as (k: string, o: object) => string)(key, params) : null;
}

/** User-facing message of any thrown value, translated when the backend sent a known code. */
export function errorMessage(err: unknown, fallback = ''): string {
  return describeError(err, translateCode, fallback);
}
