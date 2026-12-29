import React, { useEffect } from 'react';
import { listen } from '@tauri-apps/api/event';
import { crashTexts } from '../../i18n/crashTexts';
import { recordError } from '../../lib/errorReport';
import { isTauri, storageApi } from '../../services/storageApi';
import type { HostKeyPromptRequest } from '../../types';
import { DialogCrash } from './CrashScreens';
import type { CrashInfo } from './ErrorBoundary';

async function reject(requestId: string): Promise<void> {
  try {
    await storageApi.respondHostKeyPrompt(requestId, 'reject');
  } catch (err) {
    // The backend rejects unanswered prompts by itself after its timeout.
    recordError('host-key', err);
  }
}

/**
 * Stands in for the crashed host key prompt. The user cannot check any key while it is
 * displayed, so every pending or new request is rejected.
 */
export const HostKeyCrash: React.FC<{ crash: CrashInfo }> = ({ crash }) => {
  const texts = crashTexts();

  useEffect(() => {
    if (!isTauri()) return;
    let disposed = false;
    let unlisten: (() => void) | undefined;

    const rejectPending = async () => {
      const pending = await storageApi.getPendingHostKeyPrompts();
      // Closed meanwhile: the recovered dialog now shows these requests.
      if (disposed) return;
      await Promise.all(pending.map((p) => reject(p.request_id)));
    };

    // Independent of the listener: pending requests are rejected even if it cannot register.
    rejectPending().catch((err) => recordError('host-key', err));
    listen<HostKeyPromptRequest>('ssh:host-key-prompt', (e) => {
      if (!disposed) void reject(e.payload.request_id);
    })
      .then((un) => {
        if (disposed) return un();
        unlisten = un;
        // Requests emitted while the listener was being registered.
        return rejectPending();
      })
      .catch((err) => recordError('host-key', err));

    return () => {
      disposed = true;
      unlisten?.();
    };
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
