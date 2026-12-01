import type { LiveViewMode } from "./liveView";
import { browserInput, desktopInput } from "./liveView";

export interface ViewportSyncState {
  readonly mode: LiveViewMode;
  readonly box: { readonly width: number; readonly height: number };
  readonly liveOpen: boolean;
  readonly syncViewport: boolean;
  readonly interactive: boolean;
  readonly pixelRatio: number;
}

/**
 * Returns the encoded Viewport message to send on the live socket, or null when
 * the box is not measured yet, the socket is not open, or browser mode is not
 * actively syncing the viewport.
 */
export function viewportSyncMessage(state: ViewportSyncState): string | null {
  if (!state.liveOpen) return null;
  const { width, height } = state.box;
  if (width <= 0 || height <= 0) return null;
  if (state.mode === "desktop") {
    return desktopInput({
      _tag: "Viewport",
      width: Math.round(width * state.pixelRatio),
      height: Math.round(height * state.pixelRatio),
    });
  }
  if (!state.syncViewport || !state.interactive) return null;
  return browserInput({
    _tag: "Viewport",
    width: Math.round(width),
    height: Math.round(height),
  });
}
