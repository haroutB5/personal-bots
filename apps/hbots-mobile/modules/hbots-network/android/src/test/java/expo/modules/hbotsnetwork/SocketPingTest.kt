package expo.modules.hbotsnetwork

import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Test

class SocketPingTest {
  @After fun restore() {
    SocketPing.set(SocketPing.DEFAULT_SECONDS)
  }

  @Test fun startsAtThirtySecondsSoAPongBehindABigFrameDoesNotKillTheSocket() {
    assertEquals(30L, SocketPing.DEFAULT_SECONDS)
    assertEquals(30L, SocketPing.seconds)
  }

  @Test fun theKillSwitchGoesBackToFifteenSeconds() {
    assertEquals(15L, SocketPing.set(15))
    assertEquals(15L, SocketPing.seconds)
  }

  @Test fun keepsTheIntervalWithinBounds() {
    assertEquals(5L, SocketPing.set(0))
    assertEquals(5L, SocketPing.set(-30))
    assertEquals(120L, SocketPing.set(3_600))
  }
}
