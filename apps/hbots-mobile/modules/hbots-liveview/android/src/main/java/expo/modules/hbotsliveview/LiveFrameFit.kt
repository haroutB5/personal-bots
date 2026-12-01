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
    alignTop: Boolean = false,
  ): LiveFrameFit? {
    if (bitmapWidth <= 0 || bitmapHeight <= 0 || viewWidth <= 0 || viewHeight <= 0) return null
    val scale = minOf(viewWidth.toFloat() / bitmapWidth, viewHeight.toFloat() / bitmapHeight)
    val drawnWidth = bitmapWidth * scale
    val drawnHeight = bitmapHeight * scale
    return LiveFrameFit(
      scale = scale,
      translateX = (viewWidth - drawnWidth) / 2f,
      translateY = if (alignTop) 0f else (viewHeight - drawnHeight) / 2f,
      drawnWidth = drawnWidth,
      drawnHeight = drawnHeight,
    )
  }

  /**
   * The fit with the phone-side zoom on top: screen = zoom * fitted + pan.
   * [zoom] and the pan come from JavaScript (src/computer/liveZoom.ts), which
   * clamps them; the pan is in view pixels here. Zoom 1 at (0, 0) is the fit.
   */
  fun zoomed(fit: LiveFrameFit, zoom: Float, panX: Float, panY: Float): LiveFrameFit {
    val z = if (zoom.isFinite() && zoom > 0f) zoom else 1f
    val x = if (panX.isFinite()) panX else 0f
    val y = if (panY.isFinite()) panY else 0f
    return LiveFrameFit(
      scale = fit.scale * z,
      translateX = fit.translateX * z + x,
      translateY = fit.translateY * z + y,
      drawnWidth = fit.drawnWidth * z,
      drawnHeight = fit.drawnHeight * z,
    )
  }
}
