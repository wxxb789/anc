/**
 * Lightweight transient-surface coordination.
 *
 * Keeps transient popovers (like `#link-preview`) from remaining visible when
 * the reader opens another overlay (such as `#search-dialog`) or switches
 * appearance controls.
 */

const listeners = new Set<() => void>();

/** Register a callback invoked when transient surfaces should dismiss. */
export function onDismissTransient(handler: () => void): () => void {
  listeners.add(handler);
  return () => {
    listeners.delete(handler);
  };
}

/** Dismiss every registered transient surface (e.g., open link previews). */
export function dismissTransientSurfaces(): void {
  for (const handler of listeners) handler();
}
