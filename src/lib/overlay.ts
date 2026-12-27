/**
 * Topmost full-screen layer (dialog or menu backdrop), if any. They are all `fixed inset-0`
 * elements, later ones being painted over earlier ones.
 */
export function topOverlay(): Element | null {
  const layers = document.querySelectorAll('.fixed.inset-0');
  return layers[layers.length - 1] ?? null;
}
