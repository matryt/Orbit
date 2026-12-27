import type { DetectedEditor, EditorSettingsState } from '../types';

/** Display name of an editor chosen by path: its file name without `.app` / `.exe`. */
export function editorName(path: string): string {
  const base = path.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || path;
  return base.replace(/\.(app|exe)$/i, '') || base;
}

/** Detected editors, plus the chosen one when it was picked manually (or is gone). */
export function editorOptions({ path, detected }: EditorSettingsState): DetectedEditor[] {
  if (!path || detected.some((editor) => editor.path === path)) return detected;
  return [...detected, { name: editorName(path), path }];
}
