package expo.modules.hbotsliveview

/**
 * Pure fit-center transform for drawing a decoded frame bitmap into a view.
 *
 * Computed from the bitmap's actual pixel dimensions (never CSS pixel
 * metadata), so high-DPR frames (e.g. 2x screencast) and downscaled moving
 * frames fit inside the view without zooming or cropping.
 */
data class LiveFrameFit(
  val scale: Float,
  val translateX: Float,
  val translateY: Float,
  val drawnWidth: Float,
  val drawnHeight: Float,
)

object LiveFrameFitter {
  fun fit(
    bitmapWidth: Int,
    bitmapHeight: Int,
    viewWidth: Int,
    viewHeight: Int,
  ): LiveFrameFit? {
    if (bitmapWidth <= 0 || bitmapHeight <= 0 || viewWidth <= 0 || viewHeight <= 0) return null
    val scale = minOf(viewWidth.toFloat() / bitmapWidth, viewHeight.toFloat() / bitmapHeight)
    val drawnWidth = bitmapWidth * scale
    val drawnHeight = bitmapHeight * scale
    return LiveFrameFit(
      scale = scale,
      translateX = (viewWidth - drawnWidth) / 2f,
      translateY = (viewHeight - drawnHeight) / 2f,
      drawnWidth = drawnWidth,
      drawnHeight = drawnHeight,
    )
  }
}
