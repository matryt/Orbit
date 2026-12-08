import frCommon from './locales/fr/common.json';
import enCommon from './locales/en/common.json';

/** French is the reference language: its files define the key set and the key types. */
export const resources = {
  fr: { common: frCommon },
  en: { common: enCommon },
} as const;

export const DEFAULT_NAMESPACE = 'common';
export const NAMESPACES = Object.keys(resources.fr) as (keyof typeof resources.fr)[];
