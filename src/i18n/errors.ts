import i18n from './index';
import { describeError } from '../lib/backendError';
import type { ConnectionRole } from '../lib/connectionLog';

const ROLES: readonly string[] = ['target', 'bastion'] satisfies ConnectionRole[];

/**
 * Interpolation options for backend params: the `role` identifier is replaced by its
 * translation, and a numeric `count` becomes a number so i18next picks the plural form.
 */
export function localizeParams(params: Record<string, string>): Record<string, unknown> {
  const options: Record<string, unknown> = { ...params };
  if (params.role && ROLES.includes(params.role)) {
    options.role = i18n.t(`connection:roles.${params.role as ConnectionRole}`);
  }
  if (params.count !== undefined && /^\d+$/.test(params.count)) {
    options.count = Number(params.count);
  }
  return options;
}

function translateCode(code: string, params: Record<string, string>): string | null {
  const key = `errors:${code}`;
  // Dynamic key: codes come from the backend, so they cannot be checked by the key types.
  return i18n.exists(key)
    ? (i18n.t as (k: string, o: object) => string)(key, localizeParams(params))
    : null;
}

/** User-facing message of any thrown value, translated when the backend sent a known code. */
export function errorMessage(err: unknown, fallback = ''): string {
  return describeError(err, translateCode, fallback);
}
