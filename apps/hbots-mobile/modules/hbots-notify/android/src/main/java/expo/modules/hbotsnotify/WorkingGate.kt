package expo.modules.hbotsnotify

sealed interface WorkingDecision {
  data object Nothing : WorkingDecision
  /**
   * Show these bots now. `startedAt` is when the current working stretch began (the chronometer).
   * `detached`: the app stopped listening (its socket closed behind another app), so the notice says
   * it is not live and stays longer.
   */
  data class Post(val bots: List<WorkingBot>, val startedAt: Long, val detached: Boolean = false) : WorkingDecision
  /** Hold the newest list and call [WorkingGate.due] after this long. */
  data class Defer(val delayMs: Long) : WorkingDecision
  data object Clear : WorkingDecision
}

/**
 * The 15 second rule, with no clock of its own. The notification changes at most once per
 * [minGapMs]: the first list shows at once, a change inside the window waits for the window to
 * end, and a list that equals the one on screen only refreshes the safety timeout once the window
 * has passed. When the last bot stops the notification clears at once, whatever the window says.
 */
class WorkingGate(private val minGapMs: Long = MIN_GAP_MS) {
  private var lastPostAt: Long? = null
  private var shown: List<WorkingBot> = emptyList()
  private var pending: List<WorkingBot>? = null
  private var startedAt = 0L
  private var detached = false

  @Synchronized
  fun update(now: Long, bots: List<WorkingBot>): WorkingDecision {
    if (bots.isEmpty()) return clear()
    val last = lastPostAt
    if (last == null) {
      startedAt = now
      return post(now, bots)
    }
    val elapsed = now - last
    // A detached notice says it is not live: the first list after the app listens again replaces it at once.
    if (detached || elapsed >= minGapMs) return post(now, bots)
    if (bots == shown) {
      pending = null
      return WorkingDecision.Nothing
    }
    pending = bots
    return WorkingDecision.Defer(minGapMs - elapsed)
  }

  /** The deferred timer fired. */
  @Synchronized
  fun due(now: Long): WorkingDecision {
    val next = pending ?: return WorkingDecision.Nothing
    val last = lastPostAt ?: return WorkingDecision.Nothing
    if (now - last < minGapMs) return WorkingDecision.Defer(minGapMs - (now - last))
    return post(now, next)
  }

  /** The app stopped listening: the newest list, shown as not live, or nothing when no notice shows. */
  @Synchronized
  fun detach(now: Long): WorkingDecision {
    if (lastPostAt == null) return WorkingDecision.Nothing
    val bots = pending ?: shown
    lastPostAt = now
    shown = bots
    pending = null
    detached = true
    return WorkingDecision.Post(bots, startedAt, detached = true)
  }

  /**
   * A push says this bot finished (a reply, a task, a failure). A detached notice drops it, as the app
   * is not there to; a process that has posted nothing clears whatever an earlier process left.
   */
  @Synchronized
  fun botDone(now: Long, botId: String): WorkingDecision {
    if (lastPostAt == null) return WorkingDecision.Clear
    if (!detached) return WorkingDecision.Nothing
    val rest = (pending ?: shown).filter { it.botId != botId }
    if (rest.isEmpty()) {
      reset()
      return WorkingDecision.Clear
    }
    lastPostAt = now
    shown = rest
    pending = null
    return WorkingDecision.Post(rest, startedAt, detached = true)
  }

  /**
   * The app is on screen again. A detached notice, or one an earlier process left, is removed; the app
   * sends the live list as soon as it has one. A live notice stays.
   */
  @Synchronized
  fun attach(): WorkingDecision {
    if (lastPostAt != null && !detached) return WorkingDecision.Nothing
    reset()
    return WorkingDecision.Clear
  }

  @Synchronized
  fun clear(): WorkingDecision {
    val wasShowing = lastPostAt != null
    reset()
    return if (wasShowing) WorkingDecision.Clear else WorkingDecision.Nothing
  }

  @Synchronized
  fun reset() {
    lastPostAt = null
    shown = emptyList()
    pending = null
    startedAt = 0L
    detached = false
  }

  private fun post(now: Long, bots: List<WorkingBot>): WorkingDecision {
    lastPostAt = now
    shown = bots
    pending = null
    detached = false
    return WorkingDecision.Post(bots, startedAt)
  }

  companion object {
    const val MIN_GAP_MS = 15_000L
  }
}
