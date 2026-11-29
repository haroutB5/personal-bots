package expo.modules.hbotssecure

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class ExtraWindowsTest {
  private class FakeWindow(val name: String) {
    var secure = false
  }

  private fun windows() = ExtraWindows<FakeWindow> { window, on -> window.secure = on }

  @Test fun aModalAlreadyOpenWhenAPasswordFieldOpensIsShieldedToo() {
    val tracker = windows()
    val fullScreen = FakeWindow("full screen")
    tracker.created(fullScreen)
    assertFalse(fullScreen.secure)

    tracker.apply(true)

    assertTrue(fullScreen.secure)
  }

  @Test fun theShieldLeavesTheModalWhenThePasswordFieldCloses() {
    val tracker = windows()
    val fullScreen = FakeWindow("full screen")
    tracker.created(fullScreen)
    tracker.apply(true)

    tracker.apply(false)

    assertFalse(fullScreen.secure)
  }

  @Test fun aModalOpenedWhileShieldedStartsShielded() {
    val tracker = windows()
    tracker.apply(true)
    val sheet = FakeWindow("sheet")

    tracker.created(sheet)

    assertTrue(sheet.secure)
  }

  @Test fun aClosedModalIsLeftAlone() {
    val tracker = windows()
    val sheet = FakeWindow("sheet")
    tracker.created(sheet)
    tracker.destroyed(sheet)

    tracker.apply(true)

    assertFalse(sheet.secure)
    assertEquals(0, tracker.count)
  }
}
