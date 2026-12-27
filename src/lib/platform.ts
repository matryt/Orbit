/** True on macOS, where the window has an overlay titlebar with traffic lights on the left. */
export const IS_MAC = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform);

export const IS_WINDOWS = typeof navigator !== 'undefined' && /Win/.test(navigator.platform);

/** Modifier shown in shortcut hints: `⌘F` on macOS, `Ctrl+F` on Windows and Linux. */
export const MOD_KEY = IS_MAC ? '⌘' : 'Ctrl+';
