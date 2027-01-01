/** Largest image shown in Quick Look (mirrors `MAX_PREVIEW_BYTES` in `src-tauri/src/provider.rs`). */
export const MAX_IMAGE_PREVIEW_BYTES = 32 * 1024 * 1024;

/**
 * Images handed to the webview. What it can decode depends on the system: HEIC, for instance,
 * works on macOS only. The others show an "unsupported format" message.
 */
const IMAGE_TYPES = new Map([
  ['png', 'image/png'],
  ['jpg', 'image/jpeg'],
  ['jpeg', 'image/jpeg'],
  ['jfif', 'image/jpeg'],
  ['gif', 'image/gif'],
  ['webp', 'image/webp'],
  ['avif', 'image/avif'],
  ['bmp', 'image/bmp'],
  ['ico', 'image/x-icon'],
  ['svg', 'image/svg+xml'],
  ['heic', 'image/heic'],
  ['heif', 'image/heif'],
]);

/** MIME type of an image file, from its extension; `null` for anything else. */
export function imageMimeType(name: string): string | null {
  const dot = name.lastIndexOf('.');
  if (dot < 0) return null;
  return IMAGE_TYPES.get(name.slice(dot + 1).toLowerCase()) ?? null;
}
