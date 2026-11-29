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

  @Test fun aShieldTurnedOnWithNoActivityStillReachesTheNextModal() {
    val tracker = windows()
    var recentsCalls = 0

    applyShield(
      shield = shieldFor(secureScreen = true, appLockOn = false),
      activityWindow = null,
      extraWindows = tracker,
      setSecure = { window, on -> window.secure = on },
      setRecentsScreenshotAllowed = { recentsCalls++ },
    )
    val fullScreen = FakeWindow("full screen")
    tracker.created(fullScreen)

    assertTrue(fullScreen.secure)
    assertEquals(0, recentsCalls)
  }

  @Test fun theActivityWindowAndOpenModalsGetTheSameShield() {
    val tracker = windows()
    val sheet = FakeWindow("sheet")
    tracker.created(sheet)
    val activity = FakeWindow("activity")
    val recents = mutableListOf<Boolean>()

    applyShield(
      shield = shieldFor(secureScreen = false, appLockOn = true),
      activityWindow = activity,
      extraWindows = tracker,
      setSecure = { window, on -> window.secure = on },
      setRecentsScreenshotAllowed = { recents.add(it) },
    )

    assertTrue(activity.secure)
    assertTrue(sheet.secure)
    assertEquals(listOf(false), recents)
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
