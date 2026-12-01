package expo.modules.hbotsnotify

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * Drives the model the way the alarm chain does: each check runs when the previous step said,
 * and the laptop's (and phone's) state at that moment decides the observation.
 */
class LaptopWatchModelTest {
  private val min = 60_000L

  private data class Run(val notifyAt: List<Long>, val clearAt: List<Long>, val checks: Int)

  /**
   * [laptopUp] and [phoneOnline] say what is true at a time (ms from the start). [jitterMs]
   * delays each alarm, as Doze and inexact alarms do.
   */
  private fun simulate(
    durationMs: Long,
    startAt: Long = 0,
    jitterMs: (Int) -> Long = { 0 },
    phoneOnline: (Long) -> Boolean = { true },
    laptopUp: (Long) -> Boolean,
  ): Run {
    var state = LaptopWatchState()
    var t = startAt
    var i = 0
    val notifyAt = mutableListOf<Long>()
    val clearAt = mutableListOf<Long>()
    while (t <= durationMs) {
      val observation = when {
        !phoneOnline(t) -> LaptopObservation.UNKNOWN
        laptopUp(t) -> LaptopObservation.REACHABLE
        else -> LaptopObservation.UNREACHABLE
      }
      val step = LaptopWatchModel.reduce(state, observation, 1_700_000_000_000L + t)
      state = step.state
      if (step.notify) notifyAt += t
      if (step.clear) clearAt += t
      t += step.nextDelayMs + jitterMs(i++)
    }
    return Run(notifyAt, clearAt, i)
  }

  @Test fun tenMinutesUnreachableGivesExactlyOneNotification() {
    // Down at minute 7 and stays down for two hours.
    val run = simulate(127 * min) { t -> t < 7 * min }
    assertEquals("one notification, not one per check", 1, run.notifyAt.size)
    val after = run.notifyAt.single() - 7 * min
    assertTrue("alert at ${after / 1000}s after going down: not before 10 min", after >= 10 * min)
    assertTrue("alert at ${after / 1000}s after going down: within 10 min + check spacing", after <= 17 * min)
    assertTrue(run.clearAt.isEmpty())
  }

  @Test fun everyStartPhaseAlertsBetweenTenAndSeventeenMinutes() {
    // Whatever moment the laptop dies relative to the 5-minute check cycle.
    for (downAtSec in 0 until 300 step 7) {
      val down = 20 * min + downAtSec * 1000L
      val run = simulate(80 * min) { t -> t < down }
      assertEquals("down at +${downAtSec}s", 1, run.notifyAt.size)
      val after = run.notifyAt.single() - down
      assertTrue("down at +${downAtSec}s: alert after ${after / 1000}s", after in (10 * min)..(17 * min))
    }
  }

  @Test fun outagesShorterThanTenMinutesNeverNotify() {
    for (lengthMin in listOf(1L, 3L, 5L, 7L, 9L)) {
      for (offsetSec in 0 until 300 step 13) {
        val down = 30 * min + offsetSec * 1000L
        val run = simulate(120 * min) { t -> t < down || t >= down + lengthMin * min }
        assertTrue("blip of $lengthMin min at +${offsetSec}s notified", run.notifyAt.isEmpty())
      }
    }
  }

  @Test fun repeatedShortBlipsWithTheLaptopBackInBetweenNeverNotify() {
    // 6 minutes down, 6 up, for four hours: each up check resets the count.
    val run = simulate(240 * min) { t -> (t / (6 * min)) % 2 == 0L }
    assertTrue("flapping laptop notified at ${run.notifyAt}", run.notifyAt.isEmpty())
  }

  @Test fun phoneOfflineChecksNeitherCountNorAlert() {
    // Laptop down from minute 5, but the phone itself has no internet from minute 0 to 60.
    val run = simulate(60 * min, phoneOnline = { t -> t >= 60 * min }) { t -> t < 5 * min }
    assertTrue(run.notifyAt.isEmpty())
  }

  @Test fun recoveryClearsTheNotificationAndANewOutageAlertsAgain() {
    val run = simulate(120 * min) { t -> t < 10 * min || t in (40 * min) until (60 * min) }
    assertEquals(2, run.notifyAt.size)
    assertEquals(1, run.clearAt.size)
    assertTrue(run.clearAt.single() in (40 * min)..(46 * min))
  }

  @Test fun dozeDelaysOnlyMakeTheAlertLaterNeverEarlier() {
    // Every alarm held back by up to 10 minutes.
    val run = simulate(200 * min, jitterMs = { i -> (i * 7919L % 10) * min }) { t -> t < 20 * min }
    assertEquals(1, run.notifyAt.size)
    assertTrue(run.notifyAt.single() - 20 * min >= 10 * min)
  }

  @Test fun twoFailuresFurtherApartThanTheGapStartTheCountAgain() {
    val s0 = LaptopWatchState()
    val a = LaptopWatchModel.reduce(s0, LaptopObservation.UNREACHABLE, 0)
    val b = LaptopWatchModel.reduce(a.state, LaptopObservation.UNREACHABLE, 30 * min)
    assertFalse("30 min of silence between two failures is not proof of a 10 min outage", b.notify)
    assertEquals(1, b.state.fails)
    val c = LaptopWatchModel.reduce(b.state, LaptopObservation.UNREACHABLE, 40 * min)
    assertTrue(c.notify)
  }

  @Test fun aClockThatJumpsBackStartsTheCountAgain() {
    val a = LaptopWatchModel.reduce(LaptopWatchState(), LaptopObservation.UNREACHABLE, 100 * min)
    val b = LaptopWatchModel.reduce(a.state, LaptopObservation.UNREACHABLE, 50 * min)
    assertFalse(b.notify)
    assertEquals(50 * min, b.state.firstFailAt)
  }

  @Test fun unknownKeepsTheStateAndAReachableCheckResetsIt() {
    val a = LaptopWatchModel.reduce(LaptopWatchState(), LaptopObservation.UNREACHABLE, 0)
    val b = LaptopWatchModel.reduce(a.state, LaptopObservation.UNKNOWN, 2 * min)
    assertEquals(a.state, b.state)
    val c = LaptopWatchModel.reduce(b.state, LaptopObservation.REACHABLE, 4 * min)
    assertEquals(LaptopWatchState(), c.state)
    assertFalse("nothing was posted, so nothing to clear", c.clear)
  }

  @Test fun followUpIsSoonerWhileAFailureIsUnconfirmed() {
    val a = LaptopWatchModel.reduce(LaptopWatchState(), LaptopObservation.UNREACHABLE, 0)
    assertEquals(LaptopWatchModel.FOLLOW_UP_MS, a.nextDelayMs)
    val ok = LaptopWatchModel.reduce(LaptopWatchState(), LaptopObservation.REACHABLE, 0)
    assertEquals(LaptopWatchModel.CHECK_EVERY_MS, ok.nextDelayMs)
  }
}

class LaptopProbeTest {
  private val compat = """{"serverVersion":"1.67.77","android":{"minimumNativeVersion":"1.66.110"}}"""

  @Test fun phoneOfflineIsUnknownAndSendsNoRequest() {
    var asked = false
    val got = LaptopProbe.classify(false) { asked = true; ProbeAnswer(200, compat) }
    assertEquals(LaptopObservation.UNKNOWN, got)
    assertFalse(asked)
  }

  @Test fun theHandshakeIsReachable() {
    assertEquals(LaptopObservation.REACHABLE, LaptopProbe.classify(true) { ProbeAnswer(200, compat) })
  }

  @Test fun relayAndTunnelErrorsAreUnreachable() {
    val cases = listOf(
      ProbeAnswer(null, null), // timeout, DNS, refused
      ProbeAnswer(502, "<html>Bad gateway</html>"),
      ProbeAnswer(530, "<html>error code: 1033</html>"),
      ProbeAnswer(502, """{"error":"tunnel offline"}"""), // a relay's own JSON error
      ProbeAnswer(200, "<html>sign in</html>"), // a portal or login page
      ProbeAnswer(200, """{"ok":true}"""), // JSON without the handshake
      ProbeAnswer(500, "Internal Server Error"),
    )
    for (answer in cases) {
      assertEquals(answer.toString(), LaptopObservation.UNREACHABLE, LaptopProbe.classify(true) { answer })
    }
  }

  @Test fun theNotificationSaysHowLongAndWhatToDo() {
    assertEquals("Laptop offline for 10 minutes", LaptopWatchText.TITLE)
    assertEquals("hbots has not reached your laptop since 14:05. Open hbots to restart it.", LaptopWatchText.body("14:05"))
  }
}
