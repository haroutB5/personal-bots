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
}
