import React, { useEffect, useRef, useState } from 'react';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { crashTexts } from '../../i18n/crashTexts';
import { formatErrorReport } from '../../lib/errorReport';
import { topOverlay } from '../../lib/overlay';
import { ErrorBoundary, type CrashInfo } from './ErrorBoundary';

// These screens must not use the store or i18next: either may be what crashed.

const BUTTON =
  'px-3 py-1.5 text-xs font-medium rounded-lg border border-border-light bg-fill-subtle hover:bg-fill-hover text-fg-secondary hover:text-fg transition-colors';
const PRIMARY_BUTTON =
  'px-3 py-1.5 text-xs font-medium rounded-lg bg-indigo-600 hover:bg-indigo-500 text-white transition-colors';

const CrashReport: React.FC<{ crash: CrashInfo }> = ({ crash }) => {
  const texts = crashTexts();
  const [copyState, setCopyState] = useState<'idle' | 'copied' | 'failed'>('idle');
  // Built when the details open, to include errors recorded since the crash. The copied text is
  // the displayed one: the user is asked to review it first.
  const [report, setReport] = useState('');

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(report);
      setCopyState('copied');
    } catch {
      setCopyState('failed');
    }
  };

  return (
    <details
      className="w-full text-left text-[11px] text-fg-muted"
      onToggle={(e) => {
        if (!e.currentTarget.open) return;
        setReport(formatErrorReport(crash));
        setCopyState('idle');
      }}
    >
      <summary className="cursor-pointer hover:text-fg">{texts.details}</summary>
      <pre className="mt-2 max-h-40 overflow-auto p-2 rounded-lg bg-surface-inset border border-border-subtle font-mono whitespace-pre-wrap break-words select-text">
        {report}
      </pre>
      <p className="my-2">{texts.privacy}</p>
      <button type="button" onClick={copy} className={BUTTON}>
        {copyState === 'copied' ? texts.copied : copyState === 'failed' ? texts.copyFailed : texts.copy}
      </button>
    </details>
  );
};

/**
 * Replaces the whole window when the application itself cannot render. `canRetry` is false when
 * its modules failed to load: the failure is cached, only a reload can recover.
 */
export const RootCrashScreen: React.FC<{ crash: CrashInfo; canRetry: boolean }> = ({ crash, canRetry }) => {
  const texts = crashTexts();
  const inTauri = '__TAURI_INTERNALS__' in window;

  return (
    <div className="flex flex-col h-screen w-screen bg-background text-fg-secondary">
      {/* The regular title bar is gone: keep the window movable. */}
      <div data-tauri-drag-region className="h-10 flex-shrink-0" />
      <div className="flex-1 min-h-0 overflow-y-auto flex p-6">
        <div role="alert" className="m-auto w-full max-w-md flex flex-col gap-4 text-xs leading-relaxed">
          <h1 className="text-base font-semibold text-fg">{texts.rootTitle}</h1>
          <p>{canRetry ? texts.rootBody : texts.rootLoadBody}</p>
          <p className="text-fg-muted">{texts.rootWarning}</p>
          <div className="flex flex-wrap gap-2">
            {canRetry && (
              <button type="button" onClick={crash.reset} className={PRIMARY_BUTTON}>
                {texts.retry}
              </button>
            )}
            <button
              type="button"
              onClick={() => window.location.reload()}
              className={canRetry ? BUTTON : PRIMARY_BUTTON}
            >
              {texts.reload}
            </button>
            {inTauri && (
              <button type="button" onClick={() => void getCurrentWindow().close()} className={BUTTON}>
                {texts.quit}
              </button>
            )}
          </div>
          <CrashReport crash={crash} />
        </div>
      </div>
    </div>
  );
};

/** Takes the place of a crashed panel. */
export const AreaCrash: React.FC<{ crash: CrashInfo; className?: string }> = ({ crash, className = '' }) => {
  const texts = crashTexts();
  return (
    <div role="alert" className={`overflow-y-auto p-4 flex text-xs leading-relaxed text-fg-secondary ${className}`}>
      <div className="m-auto w-full max-w-sm flex flex-col items-start gap-2">
        <p className="font-semibold text-fg">{texts.areaTitle}</p>
        <p className="text-fg-muted">{texts.areaBody}</p>
        <button type="button" onClick={crash.reset} className={BUTTON}>
          {texts.retry}
        </button>
        <CrashReport crash={crash} />
      </div>
    </div>
  );
};

/** Takes the place of a crashed dialog. */
export const DialogCrash: React.FC<{
  crash: CrashInfo;
  title?: string;
  body?: string;
  onClose: () => void;
}> = ({ crash, title, body, onClose }) => {
  const texts = crashTexts();
  const overlayRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    // Capture phase: keeps background shortcuts from firing while the dialog is open.
    const onKeyDown = (e: KeyboardEvent) => {
      const overlay = overlayRef.current;
      // The keys are for the dialog on top.
      if (!overlay || topOverlay() !== overlay) return;
      e.stopPropagation();
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
        return;
      }
      if (e.key !== 'Tab') return;
      // The content of closed details is not a tab stop.
      const items = Array.from(overlay.querySelectorAll<HTMLElement>('button, summary')).filter(
        (el) => el.tagName === 'SUMMARY' || !el.closest('details:not([open])')
      );
      const first = items[0];
      const last = items[items.length - 1];
      const inside = overlay.contains(document.activeElement);
      if (e.shiftKey && (document.activeElement === first || !inside)) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && (document.activeElement === last || !inside)) {
        e.preventDefault();
        first.focus();
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [onClose]);

  return (
    <div ref={overlayRef} className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/60 backdrop-blur-sm">
      <div
        role="alertdialog"
        aria-modal="true"
        aria-label={title ?? texts.areaTitle}
        className="w-full max-w-md max-h-[90vh] overflow-y-auto p-6 bg-surface-elevated border border-border-light rounded-2xl shadow-2xl flex flex-col items-start gap-4 text-xs leading-relaxed text-fg-secondary"
      >
        <h2 className="text-sm font-semibold text-fg">{title ?? texts.areaTitle}</h2>
        <p>{body ?? texts.areaBody}</p>
        <button type="button" autoFocus onClick={onClose} className={PRIMARY_BUTTON}>
          {texts.close}
        </button>
        <CrashReport crash={crash} />
      </div>
    </div>
  );
};

/**
 * Boundary of a dialog. `onClose` must clear the state that opened it, otherwise the dialog
 * would render, and crash, again.
 */
export const DialogBoundary: React.FC<{
  area: string;
  onClose: () => void;
  children: React.ReactNode;
}> = ({ area, onClose, children }) => (
  <ErrorBoundary
    area={area}
    fallback={(crash) => (
      <DialogCrash
        crash={crash}
        onClose={() => {
          onClose();
          crash.reset();
        }}
      />
    )}
  >
    {children}
  </ErrorBoundary>
);
