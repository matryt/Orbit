/** Sections of the settings dialog, in display order. */
export const SETTINGS_SECTIONS = ['general', 'network', 'history', 'updates'] as const;
export type SettingsSection = (typeof SETTINGS_SECTIONS)[number];
