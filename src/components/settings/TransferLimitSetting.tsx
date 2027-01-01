import React, { useId } from 'react';
import { useTranslation } from 'react-i18next';
import { useOrbitFields } from '../../store/useOrbitStore';
import { DEFAULT_TRANSFER_LIMIT, TRANSFER_LIMIT_OPTIONS } from '../../lib/transferLimit';

/** Number of simultaneous transfers; applies immediately, running files go on to their end. */
export const TransferLimitSetting: React.FC = () => {
  const { t } = useTranslation();
  const id = useId();
  const { transferLimit, setTransferLimit } = useOrbitFields('transferLimit', 'setTransferLimit');

  return (
    <div className="space-y-2">
      <label htmlFor={id} className="block font-medium text-fg">
        {t('transferLimit.label')}
      </label>
      <select
        id={id}
        value={transferLimit}
        aria-describedby={`${id}-hint`}
        onChange={(e) => setTransferLimit(Number(e.target.value))}
        className="w-56 bg-surface-muted border border-border-light rounded-md px-3 py-1.5 text-fg focus:outline-none focus:border-indigo-500/50"
      >
        {TRANSFER_LIMIT_OPTIONS.map((value) => (
          <option key={value} value={value}>
            {value === DEFAULT_TRANSFER_LIMIT ? t('transferLimit.default', { value }) : value}
          </option>
        ))}
      </select>
      <p id={`${id}-hint`} className="text-[11px] text-fg-subtle leading-relaxed">
        {t('transferLimit.hint')}
      </p>
    </div>
  );
};
