/**
 * Coloured label of a connection ("prod", "staging"...), and its option asking before changes.
 */
import type { ConnectionProfile } from '../types/index.ts';
import { truncateFolderName } from './profileFolders.ts';

export const LABEL_COLORS = ['red', 'orange', 'green', 'blue', 'purple', 'gray'] as const;
export type LabelColor = (typeof LABEL_COLORS)[number];
export const MAX_LABEL_LENGTH = 16;

type LabelFields = Pick<ConnectionProfile, 'label' | 'labelColor' | 'confirmChanges'>;

/** Label to display, or `undefined` without one. A missing or unknown colour is shown in gray. */
export function profileLabel(
  profile: { label?: unknown; labelColor?: unknown } | null | undefined
): { text: string; color: LabelColor } | undefined {
  const text = typeof profile?.label === 'string' ? truncateFolderName(profile.label.trim(), MAX_LABEL_LENGTH) : '';
  if (!text) return undefined;
  return { text, color: LABEL_COLORS.find((c) => c === profile?.labelColor) ?? 'gray' };
}

/** Cleaned label fields of a form, an export or an imported file; unset ones are left out. */
export function labelFields(raw: { label?: unknown; labelColor?: unknown; confirmChanges?: unknown }): LabelFields {
  const label = profileLabel(raw);
  return {
    ...(label ? { label: label.text, labelColor: label.color } : {}),
    ...(raw.confirmChanges === true ? { confirmChanges: true } : {}),
  };
}
