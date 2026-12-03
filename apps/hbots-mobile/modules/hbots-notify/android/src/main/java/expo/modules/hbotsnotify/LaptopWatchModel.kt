package expo.modules.hbotsnotify

/**
 * Laptop offline alert (laptop freeze of 1 Dec 2026, fix 8). The laptop's own server sends every
 * other push, so it cannot say that it is down. The phone checks instead and posts one
 * notification once the laptop has been unreachable for 10 minutes.
 *
 * Pure rules, no Android: the alarm receiver feeds each check's result in and does what the step says.
 */
enum class LaptopObservation {
  /** The laptop's hbots server answered its version handshake. */
  REACHABLE,

  /** The phone is online (Android validated its network) but the laptop did not answer. */
  UNREACHABLE,

  /** The phone itself is offline, or the check could not tell. Never counts either way. */
  UNKNOWN,
}

data class LaptopWatchState(
  /** Phone uptime ms (elapsedRealtime) of the first failed check of this streak, 0 when none. */
  val firstFailAt: Long = 0,
  val lastFailAt: Long = 0,
  /** Failed checks in this streak: a gap over [LaptopWatchModel.MAX_GAP_MS] starts a new streak. */
  val fails: Int = 0,
  /** Failed checks since the laptop last answered, whatever the gaps. Only REACHABLE resets it. */
  val consecutive: Int = 0,
  /** Phone uptime ms of the first of the [consecutive] failures. */
  val consecutiveSince: Long = 0,
  /** Wall-clock ms of that first failure, only for the "since 14:05" text. */
  val sinceWall: Long = 0,
  /** The alert for this outage was posted. Only a REACHABLE check clears it. */
  val alerted: Boolean = false,
)

data class LaptopWatchStep(
  val state: LaptopWatchState,
  /** Post the offline notification now. */
  val notify: Boolean,
  /** Take the offline notification down: the laptop answered again. */
  val clear: Boolean,
  val nextDelayMs: Long,
)

object LaptopWatchModel {
  const val ALERT_AFTER_MS = 10 * 60_000L
  const val CHECK_EVERY_MS = 5 * 60_000L

  /** On cellular/metered networks with the screen off, wake the radio less often while steady. */
  const val CELLULAR_IDLE_CHECK_EVERY_MS = 15 * 60_000L

  /** While a failure is unconfirmed, check again sooner so a real outage alerts near 10 minutes. */
  const val FOLLOW_UP_MS = 2 * 60_000L

  /** Steady-state check spacing: 15 min when metered/cellular and screen off, else 5 min. */
  fun steadyCheckIntervalMs(meteredOrCellular: Boolean, screenInteractive: Boolean): Long =
    if (meteredOrCellular && !screenInteractive) CELLULAR_IDLE_CHECK_EVERY_MS else CHECK_EVERY_MS

  /**
   * Two failed checks further apart than this (the phone slept, or had no internet) are not proof
   * of one 10-minute outage on their own: the laptop may have been back in between.
   */
  const val MAX_GAP_MS = 16 * 60_000L

  /**
   * When checks run further apart than [MAX_GAP_MS] (App Standby can allow only one or two alarms
   * an hour), this many failures in a row with no answer in between still alert.
   */
  const val SPARSE_FAILS = 3

  /** A failure this long after the previous one starts a new run (the laptop was surely back). */
  const val MAX_RUN_GAP_MS = 3 * 60 * 60_000L

  /**
   * A frame from the laptop moves the pending check only when that moves it by at least this much,
   * so an app that reports once a minute re-arms the alarm once a minute (less than the minute, so
   * a report a few ms early is not skipped), not on every report.
   */
  const val PROOF_MIN_SHIFT_MS = 50_000L

  /** With a failure on record, a frame brings the next real check this close. */
  const val PROOF_RECHECK_MS = 60_000L

  /**
   * The app's live socket to the laptop proved it reachable at [now] (android-laptop-watch-proof):
   * the same fact a passing check records, so the next check can wait [CHECK_EVERY_MS] from here.
   * Returns when the next check should run, or null to keep the pending one ([nextAt], 0 when
   * none is set). A pending check that is already later than that (after an alert) stays.
   * The alert timing is unchanged: a laptop that goes away is first checked at most
   * [CHECK_EVERY_MS] after the last proof, exactly as after the last passing check.
   * Not [clean] (a failure streak or an alert on record): the frame may be one held back from before
   * the laptop stopped, so it proves nothing. A real check decides within [PROOF_RECHECK_MS], never
   * later than one already due, and only that check ends the streak or takes the alert down.
   */
  fun checkAfterProof(
    nextAt: Long,
    now: Long,
    clean: Boolean = true,
    checkEveryMs: Long = CHECK_EVERY_MS,
  ): Long? {
    if (!clean) {
      val soon = now + PROOF_RECHECK_MS
      return if (nextAt <= 0L || nextAt > soon) soon else null
    }
    val target = now + checkEveryMs
    return if (nextAt <= 0L || target - nextAt >= PROOF_MIN_SHIFT_MS) target else null
  }

  /**
   * [now] is phone uptime (SystemClock.elapsedRealtime: counts deep sleep, never jumps); the
   * caller starts again from a fresh state, keeping only `alerted`, after a phone reboot.
   * [wallNow] is used only for the notification text.
   */
  fun reduce(
    state: LaptopWatchState,
    observation: LaptopObservation,
    now: Long,
    wallNow: Long = now,
    checkEveryMs: Long = CHECK_EVERY_MS,
  ): LaptopWatchStep =
    when (observation) {
      LaptopObservation.REACHABLE ->
        LaptopWatchStep(LaptopWatchState(), notify = false, clear = state.alerted, nextDelayMs = checkEveryMs)

      LaptopObservation.UNKNOWN ->
        LaptopWatchStep(
          state,
          notify = false,
          clear = false,
          nextDelayMs = if (state.fails > 0 && !state.alerted) minOf(CHECK_EVERY_MS, checkEveryMs) else checkEveryMs,
        )

      LaptopObservation.UNREACHABLE -> {
        val inOrder = now >= state.lastFailAt
        val continues = state.fails > 0 && inOrder && now - state.lastFailAt <= MAX_GAP_MS
        val runContinues = state.consecutive > 0 && inOrder && now - state.lastFailAt <= MAX_RUN_GAP_MS
        val next = state.copy(
          firstFailAt = if (continues) state.firstFailAt else now,
          lastFailAt = now,
          fails = if (continues) state.fails + 1 else 1,
          consecutive = if (runContinues) state.consecutive + 1 else 1,
          consecutiveSince = if (runContinues) state.consecutiveSince else now,
          sinceWall = if (runContinues) state.sinceWall else wallNow,
          // `alerted` is kept: nothing showed the laptop back, so it is the same outage.
        )
        val dense = next.fails >= 2 && now - next.firstFailAt >= ALERT_AFTER_MS
        // Only for checks the phone could not make closer together: two failures minutes apart
        // after an old stray one are a blip, and the dense rule already covers close checks.
        val sparse = !continues && next.consecutive >= SPARSE_FAILS && now - next.consecutiveSince >= ALERT_AFTER_MS
        val notify = !next.alerted && (dense || sparse)
        val after = if (notify) next.copy(alerted = true) else next
        LaptopWatchStep(
          after,
          notify = notify,
          clear = false,
          nextDelayMs = if (after.alerted) checkEveryMs else FOLLOW_UP_MS,
        )
      }
    }
}
