import React, { useEffect } from 'react';
import { listen } from '@tauri-apps/api/event';
import { crashTexts } from '../../i18n/crashTexts';
import { recordError } from '../../lib/errorReport';
import { startRejectingPrompts } from '../../lib/hostKeyPrompts';
import { isTauri, storageApi } from '../../services/storageApi';
import type { HostKeyPromptRequest } from '../../types';
import { DialogCrash } from './CrashScreens';
import type { CrashInfo } from './ErrorBoundary';

/**
 * Stands in for the crashed host key prompt. The user cannot check any key while it is
 * displayed, so every pending or new request is rejected.
 */
export const HostKeyCrash: React.FC<{ crash: CrashInfo }> = ({ crash }) => {
  const texts = crashTexts();

  useEffect(() => {
    if (!isTauri()) return;
    return startRejectingPrompts({
      getPending: () => storageApi.getPendingHostKeyPrompts(),
      respond: (requestId, decision) => storageApi.respondHostKeyPrompt(requestId, decision),
      listen: (onPrompt) => listen<HostKeyPromptRequest>('ssh:host-key-prompt', (e) => onPrompt(e.payload)),
      onError: (err) => recordError('host-key', err),
    });
  }, []);

  return (
    <DialogCrash
      crash={crash}
      title={texts.hostKeyTitle}
      body={texts.hostKeyBody}
      onClose={crash.reset}
    />
  );
};
