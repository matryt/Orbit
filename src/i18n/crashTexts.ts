/**
 * Texts of the crash screens. Deliberately outside i18next and the locale files: they must
 * still render when i18next itself failed to load.
 */
import {
  type SupportedLanguage,
  effectiveLanguagePreference,
  getSystemLocales,
  loadLanguagePreference,
  resolveLanguage,
} from './language';

const fr = {
  rootTitle: "Orbit a rencontré une erreur",
  rootBody:
    "L'interface ne peut plus s'afficher. Réessayez, ou rechargez l'interface si l'erreur revient.",
  rootLoadBody: "L'interface n'a pas pu être chargée. Rechargez-la pour réessayer.",
  rootWarning:
    "Recharger fait perdre le suivi des transferts en cours. Fermer Orbit supprime aussi les copies locales modifiées qui n'ont pas encore été envoyées.",
  areaTitle: "Cette partie d'Orbit a rencontré une erreur",
  areaBody: "Le reste de l'application reste utilisable.",
  hostKeyTitle: "La vérification du serveur a échoué",
  hostKeyBody:
    "Orbit n'a pas pu afficher la demande de vérification de la clé du serveur. Par sécurité, les connexions en attente sont refusées.",
  retry: 'Réessayer',
  reload: "Recharger l'interface",
  close: 'Fermer',
  quit: 'Fermer Orbit',
  copy: 'Copier les détails',
  copied: 'Détails copiés',
  copyFailed: 'Copie impossible',
  details: 'Détails techniques',
  privacy: 'Les détails peuvent contenir des noms de fichiers ou de serveurs : relisez-les avant de les partager.',
};

export type CrashTexts = typeof fr;

const en: CrashTexts = {
  rootTitle: 'Orbit ran into an error',
  rootBody: 'The interface can no longer be displayed. Try again, or reload it if the error comes back.',
  rootLoadBody: 'The interface could not be loaded. Reload it to try again.',
  rootWarning:
    'Reloading loses track of the running transfers. Closing Orbit also deletes edited local copies that have not been uploaded yet.',
  areaTitle: 'This part of Orbit ran into an error',
  areaBody: 'The rest of the application still works.',
  hostKeyTitle: 'Server verification failed',
  hostKeyBody:
    'Orbit could not display the server key verification prompt. For your safety, pending connections are rejected.',
  retry: 'Try again',
  reload: 'Reload the interface',
  close: 'Close',
  quit: 'Close Orbit',
  copy: 'Copy details',
  copied: 'Details copied',
  copyFailed: 'Copy failed',
  details: 'Technical details',
  privacy: 'The details may contain file or server names: review them before sharing.',
};

const TEXTS: Record<SupportedLanguage, CrashTexts> = { fr, en };

export function crashTexts(): CrashTexts {
  return TEXTS[resolveLanguage(effectiveLanguagePreference(loadLanguagePreference()), getSystemLocales())];
}
