package expo.modules.hbotsliveview

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class LiveFrameFitTest {
  @Test
  fun `fits a 2x DPR bitmap into the view without zooming or cropping`() {
    // CSS meta is 360x640, decoded 2x DPR bitmap is 720x1280, phone view is 1080x1920.
    val fit = LiveFrameFitter.fit(bitmapWidth = 720, bitmapHeight = 1280, viewWidth = 1080, viewHeight = 1920)
    assertNotNull(fit)
    assertEquals(1.5f, fit!!.scale, 0.0001f)
    assertEquals(1080f, fit.drawnWidth, 0.01f)
    assertEquals(1920f, fit.drawnHeight, 0.01f)
    assertEquals(0f, fit.translateX, 0.01f)
    assertEquals(0f, fit.translateY, 0.01f)
    assertTrue(fit.translateX >= 0f && fit.translateX + fit.drawnWidth <= 1080.01f)
    assertTrue(fit.translateY >= 0f && fit.translateY + fit.drawnHeight <= 1920.01f)
  }

  @Test
  fun `fits a moving-profile downscaled bitmap inside the view without cropping`() {
    // Moving profile downscales bitmap to 520x924 inside 1080x1920 view.
    val fit = LiveFrameFitter.fit(bitmapWidth = 520, bitmapHeight = 924, viewWidth = 1080, viewHeight = 1920)
    assertNotNull(fit)
    assertEquals(1080f / 520f, fit!!.scale, 0.0001f)
    assertEquals(1080f, fit.drawnWidth, 0.01f)
    assertTrue(fit.drawnHeight <= 1920.01f)
    assertEquals(0f, fit.translateX, 0.01f)
    assertEquals((1920f - fit.drawnHeight) / 2f, fit.translateY, 0.01f)
    assertTrue(fit.translateX >= 0f && fit.translateX + fit.drawnWidth <= 1080.01f)
    assertTrue(fit.translateY >= 0f && fit.translateY + fit.drawnHeight <= 1920.01f)
  }

  @Test
  fun `letterboxes a landscape bitmap centered in a portrait view`() {
    val fit = LiveFrameFitter.fit(bitmapWidth = 1280, bitmapHeight = 720, viewWidth = 1080, viewHeight = 1920)
    assertNotNull(fit)
    assertEquals(1080f / 1280f, fit!!.scale, 0.0001f)
    assertEquals(1080f, fit.drawnWidth, 0.01f)
    assertEquals(607.5f, fit.drawnHeight, 0.01f)
    assertEquals(0f, fit.translateX, 0.01f)
    assertEquals((1920f - 607.5f) / 2f, fit.translateY, 0.01f)
  }

  @Test
  fun `returns null when bitmap or view dimensions are zero or negative`() {
    assertNull(LiveFrameFitter.fit(bitmapWidth = 0, bitmapHeight = 1280, viewWidth = 1080, viewHeight = 1920))
    assertNull(LiveFrameFitter.fit(bitmapWidth = 720, bitmapHeight = 0, viewWidth = 1080, viewHeight = 1920))
    assertNull(LiveFrameFitter.fit(bitmapWidth = 720, bitmapHeight = 1280, viewWidth = 0, viewHeight = 1920))
    assertNull(LiveFrameFitter.fit(bitmapWidth = 720, bitmapHeight = 1280, viewWidth = 1080, viewHeight = -1))
  }

  @Test
  fun `puts the fitted frame at the top while the keyboard is up`() {
    val fit = LiveFrameFitter.fit(bitmapWidth = 5760, bitmapHeight = 1080, viewWidth = 1080, viewHeight = 2100, alignTop = true)
    assertNotNull(fit)
    assertEquals(0f, fit!!.translateY, 0.01f)
    assertEquals(0f, fit.translateX, 0.01f)
  }

  @Test
  fun `zoom 1 at no pan is exactly the fit`() {
    val fit = LiveFrameFitter.fit(bitmapWidth = 5760, bitmapHeight = 1080, viewWidth = 1080, viewHeight = 2100)!!
    assertEquals(fit, LiveFrameFitter.zoomed(fit, 1f, 0f, 0f))
  }

  @Test
  fun `zoom composes as screen = zoom times fitted plus pan, like liveZoom ts`() {
    // 3x zoom of a letterboxed wide desktop, panned 900 px left (view pixels).
    val fit = LiveFrameFitter.fit(bitmapWidth = 5760, bitmapHeight = 1080, viewWidth = 1080, viewHeight = 2100)!!
    val zoomed = LiveFrameFitter.zoomed(fit, 3f, -900f, -2100f)
    assertEquals(fit.scale * 3f, zoomed.scale, 0.0001f)
    // A bitmap pixel lands where JS's frameToScreen puts it: zoom * (fit.t + p * fit.scale) + pan.
    val px = 2000f
    val py = 500f
    val screenX = zoomed.translateX + px * zoomed.scale
    val screenY = zoomed.translateY + py * zoomed.scale
    assertEquals(3f * (fit.translateX + px * fit.scale) - 900f, screenX, 0.01f)
    assertEquals(3f * (fit.translateY + py * fit.scale) - 2100f, screenY, 0.01f)
    assertEquals(fit.drawnWidth * 3f, zoomed.drawnWidth, 0.01f)
  }

  @Test
  fun `a bad zoom from JavaScript draws the fit`() {
    val fit = LiveFrameFitter.fit(bitmapWidth = 720, bitmapHeight = 1280, viewWidth = 1080, viewHeight = 1920)!!
    assertEquals(fit, LiveFrameFitter.zoomed(fit, Float.NaN, Float.NaN, Float.POSITIVE_INFINITY))
    assertEquals(fit, LiveFrameFitter.zoomed(fit, 0f, 0f, 0f))
  }

  @Test
  fun `rotation is only unlocked while full screen is open`() {
    assertEquals(android.content.pm.ActivityInfo.SCREEN_ORIENTATION_SENSOR, LiveRotation.requestedOrientation(true))
    assertEquals(android.content.pm.ActivityInfo.SCREEN_ORIENTATION_PORTRAIT, LiveRotation.requestedOrientation(false))
  }
}
