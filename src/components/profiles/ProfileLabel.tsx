import React from 'react';
import { useTranslation } from 'react-i18next';
import type { ConnectionProfile } from '../../types';
import { type LabelColor, profileLabel } from '../../lib/profileLabel';

const BADGE_COLORS: Record<LabelColor, string> = {
  red: 'bg-red-500/15 text-red-700 dark:text-red-300 border-red-500/40',
  orange: 'bg-orange-500/15 text-orange-700 dark:text-orange-300 border-orange-500/40',
  green: 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 border-emerald-500/40',
  blue: 'bg-sky-500/15 text-sky-700 dark:text-sky-300 border-sky-500/40',
  purple: 'bg-violet-500/15 text-violet-700 dark:text-violet-300 border-violet-500/40',
  gray: 'bg-zinc-500/15 text-zinc-700 dark:text-zinc-300 border-zinc-500/40',
};

/** Solid colours of the form's colour picker. */
export const LABEL_DOT_COLORS: Record<LabelColor, string> = {
  red: 'bg-red-500',
  orange: 'bg-orange-500',
  green: 'bg-emerald-500',
  blue: 'bg-sky-500',
  purple: 'bg-violet-500',
  gray: 'bg-zinc-500',
};

/** Coloured label of a connection; nothing without a label. */
export const ProfileLabelBadge: React.FC<{
  profile: Pick<ConnectionProfile, 'name' | 'label' | 'labelColor'> | null | undefined;
  className?: string;
}> = ({ profile, className = '' }) => {
  const label = profileLabel(profile);
  if (!profile || !label) return null;
  return (
    <span
      title={profile.name}
      className={`inline-block flex-shrink-0 max-w-[7.5rem] truncate align-middle px-1.5 py-px rounded border text-[10px] leading-[14px] font-sans font-semibold ${BADGE_COLORS[label.color]} ${className}`}
    >
      {label.text}
    </span>
  );
};

/** Line naming the connection a dialog is about to change, for those with a label or a confirmation. */
export const ProfileReminder: React.FC<{ profile: ConnectionProfile | null | undefined }> = ({ profile }) => {
  const { t } = useTranslation('explorer');
  if (!profile || !(profile.confirmChanges || profileLabel(profile))) return null;
  return (
    <p className="mb-3 flex items-center gap-1.5 min-w-0 text-xs text-fg-muted">
      <span className="flex-shrink-0">{t('confirmChange.on')}</span>
      <span className="truncate font-medium text-fg">{profile.name}</span>
      <ProfileLabelBadge profile={profile} />
    </p>
  );
};
