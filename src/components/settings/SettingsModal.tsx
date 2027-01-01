import React, { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Globe, History, Rocket, Settings, SlidersHorizontal, X } from 'lucide-react';
import { useOrbitStore } from '../../store/useOrbitStore';
import { SETTINGS_SECTIONS, type SettingsSection } from '../../lib/settingsSections';
import { topOverlay } from '../../lib/overlay';
import { GeneralSection } from './GeneralSection';
import { NetworkSection } from './NetworkSection';
import { HistorySection } from './HistorySection';
import { UpdatesSection } from './UpdatesSection';

const SECTIONS: Record<SettingsSection, { Icon: React.ElementType; Content: React.FC }> = {
  general: { Icon: SlidersHorizontal, Content: GeneralSection },
  network: { Icon: Globe, Content: NetworkSection },
  history: { Icon: History, Content: HistorySection },
  updates: { Icon: Rocket, Content: UpdatesSection },
};

/** Application settings, one section at a time. */
export const SettingsModal: React.FC<{ section: SettingsSection }> = ({ section }) => {
  const { t } = useTranslation();
  const openSettings = useOrbitStore((s) => s.openSettings);
  const closeSettings = useOrbitStore((s) => s.closeSettings);
  const overlayRef = useRef<HTMLDivElement>(null);
  const activeTabRef = useRef<HTMLButtonElement>(null);

  // Visited sections stay mounted (hidden), so switching does not drop unsaved input.
  const [visited, setVisited] = useState<SettingsSection[]>([section]);
  if (!visited.includes(section)) setVisited([...visited, section]);

  // Another dialog (update, host key...) can open on top at any time: make this one inert
  // meanwhile, so its focused control cannot be activated from behind.
  const [covered, setCovered] = useState(false);
  useEffect(() => {
    const update = () => setCovered(topOverlay() !== overlayRef.current);
    const observer = new MutationObserver(update);
    observer.observe(document.body, { childList: true, subtree: true });
    update();
    return () => observer.disconnect();
  }, []);

  // `inert` drops the focus: take it back once uncovered.
  const wasCovered = useRef(false);
  useEffect(() => {
    if (wasCovered.current && !covered) activeTabRef.current?.focus();
    wasCovered.current = covered;
  }, [covered]);

  // Focus management: focus inside on open, trap Tab, close on Escape, restore focus on close.
  useEffect(() => {
    const opener = document.activeElement as HTMLElement | null;
    activeTabRef.current?.focus();
    const onKeyDown = (e: KeyboardEvent) => {
      // The keys are for the dialog on top.
      if (topOverlay() !== overlayRef.current) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        closeSettings();
        return;
      }
      if (e.key !== 'Tab') return;
      // Only the checked radio of a group is a tab stop.
      const items = Array.from(
        overlayRef.current?.querySelectorAll<HTMLElement>(
          'button:not([disabled]), input:not([disabled]):not([type="radio"]), input[type="radio"]:checked, select:not([disabled]), textarea:not([disabled])'
        ) ?? []
      ).filter((el) => el.getClientRects().length > 0);
      if (items.length === 0) return;
      const first = items[0];
      const last = items[items.length - 1];
      const inside = overlayRef.current?.contains(document.activeElement);
      if (e.shiftKey && (document.activeElement === first || !inside)) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && (document.activeElement === last || !inside)) {
        e.preventDefault();
        first.focus();
      }
    };
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('keydown', onKeyDown);
      if (opener && document.contains(opener)) opener.focus();
    };
  }, [closeSettings]);

  return (
    <div
      ref={overlayRef}
      inert={covered}
      role="dialog"
      aria-modal="true"
      aria-labelledby="settings-title"
      className="fixed inset-0 z-50 bg-black/60 backdrop-blur-sm flex items-center justify-center p-4 animate-in fade-in duration-150"
    >
      <div className="w-full max-w-2xl h-[34rem] max-h-[90vh] bg-surface-elevated border border-border-light rounded-xl shadow-2xl overflow-hidden flex flex-col">
        <div className="h-12 px-5 border-b border-border-subtle flex items-center justify-between bg-surface-muted/60 select-none flex-shrink-0">
          <h2 id="settings-title" className="text-sm font-semibold text-fg flex items-center gap-2">
            <Settings className="w-4 h-4 text-indigo-500 dark:text-indigo-400" />
            {t('settings.title')}
          </h2>
          <button
            type="button"
            onClick={closeSettings}
            aria-label={t('settings.close')}
            title={t('settings.close')}
            className="p-1.5 rounded-md hover:bg-fill-hover text-fg-muted hover:text-fg transition-colors"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="flex flex-1 min-h-0">
          <nav
            aria-label={t('settings.title')}
            className="w-40 flex-shrink-0 p-2 space-y-0.5 border-r border-border-subtle bg-surface-muted/30 overflow-y-auto"
          >
            {SETTINGS_SECTIONS.map((id) => {
              const { Icon } = SECTIONS[id];
              const active = id === section;
              return (
                <button
                  key={id}
                  ref={active ? activeTabRef : undefined}
                  type="button"
                  aria-current={active ? 'page' : undefined}
                  onClick={() => openSettings(id)}
                  className={`w-full flex items-center gap-2 px-2.5 py-1.5 rounded-md text-xs text-left transition-colors ${
                    active ? 'bg-fill-strong text-fg font-medium' : 'text-fg-muted hover:text-fg hover:bg-fill-hover'
                  }`}
                >
                  <Icon className="w-3.5 h-3.5 flex-shrink-0" />
                  <span className="truncate">{t(`settings.sections.${id}`)}</span>
                </button>
              );
            })}
          </nav>

          {visited.map((id) => {
            const { Content } = SECTIONS[id];
            return (
              <section
                key={id}
                aria-label={t(`settings.sections.${id}`)}
                className={id === section ? 'flex-1 min-w-0 flex flex-col text-xs' : 'hidden'}
              >
                <Content />
              </section>
            );
          })}
        </div>
      </div>
    </div>
  );
};
