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
    checkEveryMs: Long = LaptopWatchModel.CHECK_EVERY_MS,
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
      val step = LaptopWatchModel.reduce(
        state,
        observation,
        3_600_000L + t,
        1_700_000_000_000L + t,
        checkEveryMs = checkEveryMs,
      )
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

  @Test fun checksFurtherApartThanTheGapStillAlertOnce() {
    // App Standby lets the alarm fire only every 25 (or 60) minutes during the outage.
    for (gap in listOf(17L, 25L, 60L)) {
      val run = simulate(400 * min, jitterMs = { i -> if (i == 0) 0 else gap * min - LaptopWatchModel.FOLLOW_UP_MS }) { t -> t < 7 * min }
      assertEquals("checks every $gap min", 1, run.notifyAt.size)
      assertTrue(run.notifyAt.single() - 7 * min >= 10 * min)
    }
  }

  @Test fun sparseChecksNeedThreeFailuresInARow() {
    val a = LaptopWatchModel.reduce(LaptopWatchState(), LaptopObservation.UNREACHABLE, 0)
    val b = LaptopWatchModel.reduce(a.state, LaptopObservation.UNREACHABLE, 30 * min)
    assertFalse("two failures 30 min apart are not enough", b.notify)
    val up = LaptopWatchModel.reduce(b.state, LaptopObservation.REACHABLE, 60 * min)
    val c = LaptopWatchModel.reduce(up.state, LaptopObservation.UNREACHABLE, 90 * min)
    assertFalse("an answer in between starts the count again", c.notify)
    assertEquals(1, c.state.consecutive)
    val d = LaptopWatchModel.reduce(c.state, LaptopObservation.UNREACHABLE, 120 * min)
    val e = LaptopWatchModel.reduce(d.state, LaptopObservation.UNREACHABLE, 150 * min)
    assertFalse(d.notify)
    assertTrue(e.notify)
  }

  @Test fun anOldStrayFailureDoesNotTurnABlipIntoAnAlert() {
    // One failure, then the phone offline for 100 min, then a 2-minute blip.
    var st = LaptopWatchModel.reduce(LaptopWatchState(), LaptopObservation.UNREACHABLE, 0).state
    for (m in 5L..100L step 5) st = LaptopWatchModel.reduce(st, LaptopObservation.UNKNOWN, m * min).state
    val b = LaptopWatchModel.reduce(st, LaptopObservation.UNREACHABLE, 101 * min)
    val c = LaptopWatchModel.reduce(b.state, LaptopObservation.UNREACHABLE, 103 * min)
    assertFalse(b.notify)
    assertFalse("a 2-minute blip after an old stray failure alerted", c.notify)
    val up = LaptopWatchModel.reduce(c.state, LaptopObservation.REACHABLE, 105 * min)
    assertFalse(up.clear)
  }

  @Test fun aRunEndsAfterThreeHoursWithoutAFailure() {
    val a = LaptopWatchModel.reduce(LaptopWatchState(), LaptopObservation.UNREACHABLE, 0)
    val b = LaptopWatchModel.reduce(a.state, LaptopObservation.UNREACHABLE, 4 * 60 * min)
    assertEquals(1, b.state.consecutive)
  }

  @Test fun theNoticeTimeIsTheFirstFailureSinceTheLastAnswer() {
    val a = LaptopWatchModel.reduce(LaptopWatchState(), LaptopObservation.UNREACHABLE, 0, wallNow = 5_000)
    val b = LaptopWatchModel.reduce(a.state, LaptopObservation.UNREACHABLE, 40 * min, wallNow = 9_000)
    assertEquals(5_000L, b.state.sinceWall)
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

  @Test fun steadyCheckIntervalStretchesOnlyOnCellularWithScreenOff() {
    assertEquals(LaptopWatchModel.CHECK_EVERY_MS, LaptopWatchModel.steadyCheckIntervalMs(meteredOrCellular = false, screenInteractive = true))
    assertEquals(LaptopWatchModel.CHECK_EVERY_MS, LaptopWatchModel.steadyCheckIntervalMs(meteredOrCellular = false, screenInteractive = false))
    assertEquals(LaptopWatchModel.CHECK_EVERY_MS, LaptopWatchModel.steadyCheckIntervalMs(meteredOrCellular = true, screenInteractive = true))
    assertEquals(LaptopWatchModel.CELLULAR_IDLE_CHECK_EVERY_MS, LaptopWatchModel.steadyCheckIntervalMs(meteredOrCellular = true, screenInteractive = false))
    assertEquals(15 * min, LaptopWatchModel.CELLULAR_IDLE_CHECK_EVERY_MS)
  }

  @Test fun cellularIdleCadenceUsesFifteenMinutesSteadyAndDropsToTwoMinutesOnFailure() {
    val idle = LaptopWatchModel.CELLULAR_IDLE_CHECK_EVERY_MS

    val ok = LaptopWatchModel.reduce(LaptopWatchState(), LaptopObservation.REACHABLE, 0, checkEveryMs = idle)
    assertEquals(idle, ok.nextDelayMs)

    val unknownClean = LaptopWatchModel.reduce(LaptopWatchState(), LaptopObservation.UNKNOWN, 0, checkEveryMs = idle)
    assertEquals(idle, unknownClean.nextDelayMs)

    val fail1 = LaptopWatchModel.reduce(LaptopWatchState(), LaptopObservation.UNREACHABLE, 0, checkEveryMs = idle)
    assertFalse(fail1.notify)
    assertEquals("first failure drops immediately to 2-min follow-up", LaptopWatchModel.FOLLOW_UP_MS, fail1.nextDelayMs)

    val unknownMidStreak = LaptopWatchModel.reduce(fail1.state, LaptopObservation.UNKNOWN, 2 * min, checkEveryMs = idle)
    assertEquals("mid-streak UNKNOWN stays at 5 min so the streak does not expire", LaptopWatchModel.CHECK_EVERY_MS, unknownMidStreak.nextDelayMs)

    var st = fail1.state
    var step = fail1
    for (m in listOf(2L, 4L, 6L, 8L, 10L)) {
      step = LaptopWatchModel.reduce(st, LaptopObservation.UNREACHABLE, m * min, checkEveryMs = idle)
      st = step.state
      if (m < 10L) {
        assertFalse("should not alert at ${m}m", step.notify)
        assertEquals(LaptopWatchModel.FOLLOW_UP_MS, step.nextDelayMs)
      }
    }
    assertTrue("alerts at 10m", step.notify)
    assertTrue(step.state.alerted)
    assertEquals("once alerted, steady cadence returns to 15 min", idle, step.nextDelayMs)

    val unknownAlerted = LaptopWatchModel.reduce(step.state, LaptopObservation.UNKNOWN, 25 * min, checkEveryMs = idle)
    assertEquals(idle, unknownAlerted.nextDelayMs)

    val recovered = LaptopWatchModel.reduce(step.state, LaptopObservation.REACHABLE, 40 * min, checkEveryMs = idle)
    assertTrue(recovered.clear)
    assertEquals(idle, recovered.nextDelayMs)
  }

  @Test fun cellularIdleSimulationChecksFourTimesPerHourAndAlertsPromptlyOnOutage() {
    val idle = LaptopWatchModel.CELLULAR_IDLE_CHECK_EVERY_MS
    val healthy = simulate(60 * min, startAt = 15 * min, checkEveryMs = idle) { true }
    assertEquals("steady 15-min cadence wakes 4 times per hour", 4, healthy.checks)
    assertTrue(healthy.notifyAt.isEmpty())

    for (downAtSec in 0 until 900 step 29) {
      val down = 30 * min + downAtSec * 1000L
      val run = simulate(120 * min, checkEveryMs = idle) { t -> t < down }
      assertEquals("down at +${downAtSec}s: one alert", 1, run.notifyAt.size)
      val after = run.notifyAt.single() - down
      assertTrue("down at +${downAtSec}s: alert after ${after / 1000}s, not before 10 min", after >= 10 * min)
      assertTrue("down at +${downAtSec}s: alert after ${after / 1000}s, within 27 min", after <= 27 * min)
    }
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

  @Test fun noAnswerCountsOnlyWhenTheSameHostsEdgeAnswers() {
    val none = ProbeAnswer(null, null)
    val edge = ProbeAnswer(200, "fl=1\nh=x.example\ncolo=FRA\n")
    assertEquals(
      "laptop hung behind a live tunnel",
      LaptopObservation.UNREACHABLE,
      LaptopProbe.classify(true, canary = { edge }) { none },
    )
    assertEquals(
      "any HTTP answer from the edge proves the phone's path",
      LaptopObservation.UNREACHABLE,
      LaptopProbe.classify(true, canary = { ProbeAnswer(404, "") }) { none },
    )
    assertEquals(
      "phone's own network is failing: says nothing",
      LaptopObservation.UNKNOWN,
      LaptopProbe.classify(true, canary = { none }) { none },
    )
  }

  @Test fun withoutAnEdgeNoAnswerIsAFailure() {
    var asked = false
    val got = LaptopProbe.classify(true, behindEdge = false, canary = { asked = true; ProbeAnswer(200, "") }) {
      ProbeAnswer(null, null)
    }
    assertEquals("a Tailscale pairing has no edge to ask", LaptopObservation.UNREACHABLE, got)
    assertFalse(asked)
  }

  @Test fun theCanaryIsAskedOnlyWhenNoAnswerCame() {
    var asked = false
    LaptopProbe.classify(true, canary = { asked = true; ProbeAnswer(200, "") }) { ProbeAnswer(530, "error code: 1033") }
    assertFalse(asked)
  }

  @Test fun theCanaryStaysOnThePairedHost() {
    assertEquals("https://abc.example.com", LaptopProbe.origin("https://abc.example.com/base/"))
    assertEquals("https://abc.example.com:8443", LaptopProbe.origin("https://abc.example.com:8443"))
    assertEquals(null, LaptopProbe.origin("http://abc.example.com"))
  }

  @Test fun theNotificationSaysHowLongAndWhatToDo() {
    assertEquals("Laptop offline for 10 minutes", LaptopWatchText.TITLE)
    assertEquals("hbots has not reached your laptop since 14:05. Open hbots to restart it.", LaptopWatchText.body("14:05"))
  }
}

/** android-laptop-watch-proof: the app's live socket stands in for a passing check. */
class LaptopWatchProofTest {
  private val min = 60_000L

  private data class ProofRun(val alarmChecks: Int, val notifyAt: List<Long>)

  /**
   * The alarm chain plus the app's proofs: while [appConnected] says the app is on screen and the
   * laptop is up, the app reports every minute (laptopProof.ts) and native re-arms the alarm with
   * [LaptopWatchModel.checkAfterProof]. A socket to a laptop that is down proves nothing.
   */
  private fun simulateWithProofs(
    durationMs: Long,
    appConnected: (Long) -> Boolean,
    laptopUp: (Long) -> Boolean,
    heldBackFrameAt: Long? = null,
  ): ProofRun {
    var state = LaptopWatchState()
    var nextAt = 60_000L
    var nextProof = 0L
    var checks = 0
    val notifyAt = mutableListOf<Long>()
    while (minOf(nextAt, nextProof) <= durationMs) {
      if (nextProof < nextAt) {
        val t = nextProof
        nextProof += min
        val heldBack = heldBackFrameAt != null && t == heldBackFrameAt
        if (!heldBack && (!appConnected(t) || !laptopUp(t))) continue
        // As LaptopWatch.noteReachable: a frame never changes the state, only when the next check runs.
        LaptopWatchModel.checkAfterProof(nextAt, t, clean = state == LaptopWatchState())?.let { nextAt = it }
        continue
      }
      val t = nextAt
      checks += 1
      val observation = if (laptopUp(t)) LaptopObservation.REACHABLE else LaptopObservation.UNREACHABLE
      val step = LaptopWatchModel.reduce(state, observation, 3_600_000L + t, 1_700_000_000_000L + t)
      state = step.state
      if (step.notify) notifyAt += t
      nextAt = t + step.nextDelayMs
    }
    return ProofRun(checks, notifyAt)
  }

  @Test fun aConnectedAppNeedsNoAlarmCheck() {
    val withProofs = simulateWithProofs(60 * min, appConnected = { true }, laptopUp = { true })
    val alarmOnly = simulateWithProofs(60 * min, appConnected = { false }, laptopUp = { true })
    assertEquals("an hour on screen, connected: no alarm check at all", 0, withProofs.alarmChecks)
    assertEquals("the same hour with the app away: a check every 5 minutes", 12, alarmOnly.alarmChecks)
  }

  @Test fun aProofMovesThePendingCheckAtMostOnceAMinute() {
    // No check pending: one is set 5 minutes out.
    assertEquals(5 * min, LaptopWatchModel.checkAfterProof(0, 0))
    // A report 30 s after the last move leaves the alarm where it is.
    assertEquals(null, LaptopWatchModel.checkAfterProof(5 * min, 30_000))
    // A minute later it moves.
    assertEquals(6 * min, LaptopWatchModel.checkAfterProof(5 * min, min))
    // A check already set later (after an alert, or sooner proofs) is never pulled in.
    assertEquals(null, LaptopWatchModel.checkAfterProof(20 * min, min))
  }

  @Test fun checkAfterProofRespectsCellularIdleCadenceAndKeepsFastRecheckWhenUnclean() {
    val idle = LaptopWatchModel.CELLULAR_IDLE_CHECK_EVERY_MS
    assertEquals(15 * min, LaptopWatchModel.checkAfterProof(0, 0, clean = true, checkEveryMs = idle))
    assertEquals(15 * min, LaptopWatchModel.checkAfterProof(5 * min, 0, clean = true, checkEveryMs = idle))
    assertEquals(null, LaptopWatchModel.checkAfterProof(15 * min, 30_000, clean = true, checkEveryMs = idle))
    assertEquals(16 * min, LaptopWatchModel.checkAfterProof(15 * min, min, clean = true, checkEveryMs = idle))
    assertEquals(null, LaptopWatchModel.checkAfterProof(20 * min, min, clean = true, checkEveryMs = idle))
    // Unclean state (failure streak or alert): real check still runs within PROOF_RECHECK_MS (1 min).
    assertEquals(min, LaptopWatchModel.checkAfterProof(15 * min, 0, clean = false, checkEveryMs = idle))
    assertEquals(null, LaptopWatchModel.checkAfterProof(30_000, 0, clean = false, checkEveryMs = idle))
  }

  @Test fun theAlertKeepsItsTenMinuteTimingWhenTheAppWasConnected() {
    // The app stays on screen while the laptop dies at every second of a 5-minute cycle: the
    // socket drops with it, so the proofs stop, and the alarm chain finds the outage alone.
    for (downAtSec in 0 until 300 step 11) {
      val downAt = 30 * min + downAtSec * 1000L
      val run = simulateWithProofs(150 * min, appConnected = { true }, laptopUp = { t -> t < downAt })
      assertEquals("down at +${downAtSec}s: one alert", 1, run.notifyAt.size)
      val after = run.notifyAt.single() - downAt
      assertTrue("down at +${downAtSec}s: alert after ${after / 1000}s, not before 10 min", after >= 10 * min)
      assertTrue("down at +${downAtSec}s: alert after ${after / 1000}s, within 17 min", after <= 17 * min)
    }
  }

  @Test fun theAlertKeepsItsTimingAfterTheAppLeavesTheScreen() {
    // On screen for 20 minutes, then in the background (no proofs); the laptop dies at 47.
    val downAt = 47 * min
    val run = simulateWithProofs(150 * min, appConnected = { t -> t < 20 * min }, laptopUp = { t -> t < downAt })
    val after = run.notifyAt.single() - downAt
    assertTrue("alert after ${after / 1000}s", after in 10 * min..17 * min)
  }

  @Test fun withAFailureOnRecordAProofOnlyBringsARealCheckWithinAMinute() {
    // The check due in 2 minutes (a follow-up) comes to 1 minute from the frame.
    assertEquals(min, LaptopWatchModel.checkAfterProof(2 * min, 0, clean = false))
    // One due sooner stays; none pending gets one in a minute.
    assertEquals(null, LaptopWatchModel.checkAfterProof(30_000, 0, clean = false))
    assertEquals(min, LaptopWatchModel.checkAfterProof(0, 0, clean = false))
    // Frames every minute never push it later, so the check runs.
    assertEquals(null, LaptopWatchModel.checkAfterProof(min, 50_000, clean = false))
  }

  @Test fun aFrameHeldBackFromBeforeTheOutageDoesNotDelayTheAlert() {
    // The app is away (no proofs); the laptop dies at 30 min. A frame it sent before dying reaches
    // JS just after the first failed check, when the alarm thawed the app.
    val downAt = 30 * min
    val plain = simulateWithProofs(150 * min, appConnected = { false }, laptopUp = { t -> t < downAt })
    val firstFail = (1..60).map { it * 5 * min + min }.first { it >= downAt }
    for (lag in listOf(0L, min)) {
      val held = simulateWithProofs(150 * min, appConnected = { false }, laptopUp = { t -> t < downAt }, heldBackFrameAt = firstFail + lag)
      val after = held.notifyAt.single() - downAt
      assertTrue("alert after ${after / 1000}s", after in 10 * min..17 * min)
      // The early check shifts the 2-minute follow-ups by at most a minute; a frame that ended the
      // streak (as before) cost the whole 5-minute wait again.
      assertTrue("at most a minute later than without the frame", held.notifyAt.single() <= plain.notifyAt.single() + min)
    }
  }
}
