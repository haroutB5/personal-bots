export interface InlineImageDimensions {
  readonly width: number;
  readonly height: number;
}

const DEFAULT_WIDTH = 240;
const DEFAULT_HEIGHT = 150;
const MAX_WIDTH = 260;
const MAX_HEIGHT = 320;
const MIN_WIDTH = 120;
const MIN_HEIGHT = 80;

/**
 * Computes the chat bubble's inline image frame from header dimensions reported by the server,
 * preserving aspect ratio without blowing up small icons or letting ultra-tall screenshots
 * dominate the screen.
 */
export function inlineImageFrame(
  dimensions: InlineImageDimensions | null | undefined,
): InlineImageDimensions {
  if (
    dimensions == null ||
    !Number.isFinite(dimensions.width) ||
    !Number.isFinite(dimensions.height) ||
    dimensions.width <= 0 ||
    dimensions.height <= 0
  ) {
    return { width: DEFAULT_WIDTH, height: DEFAULT_HEIGHT };
  }
  const scale = Math.min(1, MAX_WIDTH / dimensions.width, MAX_HEIGHT / dimensions.height);
  const width = Math.max(MIN_WIDTH, Math.min(MAX_WIDTH, Math.round(dimensions.width * scale)));
  const height = Math.max(MIN_HEIGHT, Math.min(MAX_HEIGHT, Math.round(dimensions.height * scale)));
  return { width, height };
}
