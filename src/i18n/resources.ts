import frCommon from './locales/fr/common.json';
import frConnection from './locales/fr/connection.json';
import frErrors from './locales/fr/errors.json';
import frExplorer from './locales/fr/explorer.json';
import frHistory from './locales/fr/history.json';
import frModals from './locales/fr/modals.json';
import frTransfers from './locales/fr/transfers.json';
import frUpdates from './locales/fr/updates.json';
import enCommon from './locales/en/common.json';
import enConnection from './locales/en/connection.json';
import enErrors from './locales/en/errors.json';
import enExplorer from './locales/en/explorer.json';
import enHistory from './locales/en/history.json';
import enModals from './locales/en/modals.json';
import enTransfers from './locales/en/transfers.json';
import enUpdates from './locales/en/updates.json';

/** French is the reference language: its files define the key set and the key types. */
export const resources = {
  fr: {
    common: frCommon,
    connection: frConnection,
    errors: frErrors,
    explorer: frExplorer,
    history: frHistory,
    modals: frModals,
    transfers: frTransfers,
    updates: frUpdates,
  },
  en: {
    common: enCommon,
    connection: enConnection,
    errors: enErrors,
    explorer: enExplorer,
    history: enHistory,
    modals: enModals,
    transfers: enTransfers,
    updates: enUpdates,
  },
} as const;

export const DEFAULT_NAMESPACE = 'common';
export const NAMESPACES = Object.keys(resources.fr) as (keyof typeof resources.fr)[];
