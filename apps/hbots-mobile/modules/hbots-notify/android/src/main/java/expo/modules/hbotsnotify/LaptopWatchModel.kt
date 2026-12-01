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
  /** Wall-clock ms of the first failed check of this outage, 0 when none. */
  val firstFailAt: Long = 0,
  val lastFailAt: Long = 0,
  val fails: Int = 0,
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

  /** While a failure is unconfirmed, check again sooner so a real outage alerts near 10 minutes. */
  const val FOLLOW_UP_MS = 2 * 60_000L

  /**
   * Two failed checks further apart than this (the phone slept in Doze, or had no internet) are
   * not one outage: the laptop may have been back in between, so the 10 minutes start again.
   */
  const val MAX_GAP_MS = 16 * 60_000L

  fun reduce(state: LaptopWatchState, observation: LaptopObservation, now: Long): LaptopWatchStep =
    when (observation) {
      LaptopObservation.REACHABLE ->
        LaptopWatchStep(LaptopWatchState(), notify = false, clear = state.alerted, nextDelayMs = CHECK_EVERY_MS)

      LaptopObservation.UNKNOWN ->
        LaptopWatchStep(state, notify = false, clear = false, nextDelayMs = CHECK_EVERY_MS)

      LaptopObservation.UNREACHABLE -> {
        val continues = state.fails > 0 && now >= state.lastFailAt && now - state.lastFailAt <= MAX_GAP_MS
        val next = if (continues) {
          state.copy(lastFailAt = now, fails = state.fails + 1)
        } else {
          // A new streak keeps `alerted`: nothing showed the laptop back, so it is the same outage.
          LaptopWatchState(firstFailAt = now, lastFailAt = now, fails = 1, alerted = state.alerted)
        }
        val notify = !next.alerted && next.fails >= 2 && now - next.firstFailAt >= ALERT_AFTER_MS
        val after = if (notify) next.copy(alerted = true) else next
        LaptopWatchStep(
          after,
          notify = notify,
          clear = false,
          nextDelayMs = if (after.alerted) CHECK_EVERY_MS else FOLLOW_UP_MS,
        )
      }
    }
}
