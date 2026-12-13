/** The height a video gets in the preview sheet. */
const MIN_HEIGHT = 200;
/** Before the first frame says otherwise, assume a landscape 16:9 clip. */
const DEFAULT_ASPECT = 16 / 9;

export function videoBoxHeight(input: {
  readonly width: number;
  readonly maxHeight: number;
  readonly track: { readonly width: number; readonly height: number } | null;
}): number {
  const ceiling = Math.max(MIN_HEIGHT, input.maxHeight);
  if (input.width <= 0) return Math.min(ceiling, 240);
  const aspect =
    input.track !== null && input.track.width > 0 && input.track.height > 0
      ? input.track.width / input.track.height
      : DEFAULT_ASPECT;
  return Math.round(Math.min(ceiling, Math.max(MIN_HEIGHT, input.width / aspect)));
}
