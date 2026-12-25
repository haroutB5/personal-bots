/**
 * How much of the keyboard still covers a container after the window resize took its share.
 * Compares bottom edges (layout y + height): a row appearing above shrinks the height alone.
 */
export function keyboardRemainder(input: {
  readonly baseBottom: number;
  readonly frameBottom: number;
  readonly keyboardHeight: number;
}): number {
  if (input.keyboardHeight <= 0 || input.baseBottom <= 0 || input.frameBottom <= 0) return 0;
  const shrunk = Math.max(0, input.baseBottom - input.frameBottom);
  return Math.max(0, input.keyboardHeight - shrunk);
}

/**
 * The container's bottom edge measured with the keyboard closed. It is only ever
 * replaced by a closed-keyboard layout, never cleared when the keyboard
 * hides: an edge-to-edge window does not lay out again on hide, so a cleared
 * value would stay empty and every later keyboard would get no padding.
 */
export function nextBaseBottom(input: {
  readonly previous: number | null;
  readonly layoutBottom: number;
  readonly keyboardOpen: boolean;
}): number | null {
  if (input.keyboardOpen) {
    // First laid out with the keyboard already up: this layout stands in until a closed one
    // arrives. Exact on an edge-to-edge window, which never resizes.
    return input.previous ?? (input.layoutBottom > 0 ? input.layoutBottom : null);
  }
  return input.layoutBottom > 0 ? input.layoutBottom : input.previous;
}
