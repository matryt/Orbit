import frCommon from './locales/fr/common.json';
import frConnection from './locales/fr/connection.json';
import frErrors from './locales/fr/errors.json';
import enCommon from './locales/en/common.json';
import enConnection from './locales/en/connection.json';
import enErrors from './locales/en/errors.json';

/** French is the reference language: its files define the key set and the key types. */
export const resources = {
  fr: { common: frCommon, connection: frConnection, errors: frErrors },
  en: { common: enCommon, connection: enConnection, errors: enErrors },
} as const;

export const DEFAULT_NAMESPACE = 'common';
export const NAMESPACES = Object.keys(resources.fr) as (keyof typeof resources.fr)[];
