import i18n from './index';
import { errorMessage, localizeParams } from './errors';
import { formatLogLine as formatWith } from '../lib/connectionLog';
import type { ConnectionLogLine, ConnectionRole, LogTranslator } from '../lib/connectionLog';

const translator: LogTranslator = {
  log(code, params) {
    const key = `connection:logs.${code}`;
    // Dynamic key: codes come from the backend, so they cannot be checked by the key types.
    const t = i18n.t as (k: string, o: object) => string;
    const options = localizeParams(params);
    // Plural keys exist only as `<code>_one` / `<code>_other`.
    const exists = i18n.exists(key) || i18n.exists(`${key}_other`);
    return exists ? t(key, options) : null;
  },
  role: (role: ConnectionRole) => i18n.t(`connection:roles.${role}`),
  error: (err) => errorMessage(err),
};

/** Translated `[time] [Role] message` text of a connection log line. */
export function formatLogLine(line: ConnectionLogLine): string {
  return formatWith(line, translator);
}
