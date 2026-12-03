package expo.modules.hbotsnotify

import android.app.AlarmManager
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.net.ConnectivityManager
import android.net.NetworkCapabilities
import android.os.PowerManager
import android.os.SystemClock
import android.provider.Settings
import android.util.Log
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import expo.modules.hbotsupdater.SessionSource
import java.util.Date
import java.util.concurrent.Executors

internal const val LAPTOP_WATCH_ACTION = "expo.modules.hbotsnotify.LAPTOP_WATCH"

/**
 * Laptop offline alert. While the phone is paired, an alarm checks the laptop every 5 minutes
 * (every 2 while a failure is unconfirmed) and posts one notification once it has been
 * unreachable for 10 minutes. The rules live in [LaptopWatchModel]; this object only runs them.
 *
 * An inexact allow-while-idle alarm, like the updater's: WorkManager would add an exported
 * JobService. Android 12+ limits these alarms by the app's standby bucket (a few an hour once
 * hbots has not been used for a while, fewer in Doze), so an idle phone may alert well after
 * 10 minutes, never sooner; [LaptopWatchModel.SPARSE_FAILS] keeps sparse checks alerting.
 *
 * Force-stopping the app (or an OEM "swipe away" that force-stops) removes the alarm and blocks
 * the boot receiver until hbots is opened again: Android's rule, nothing the app can change.
 */
object LaptopWatch {
  private const val TAG = "HbotsLaptopWatch"
  private const val REQUEST_CODE = 7301
  private const val PREFS = "hbots.laptopwatch"
  const val CHANNEL_ID = "laptop"
  const val NOTIFICATION_TAG = "hbots.laptop"
  const val NOTIFICATION_ID = 7301
  private const val FIRST_CHECK_MS = 60_000L

  /** An alarm this late has been lost (process killed mid-check, a failed set): set it again. */
  private const val OVERDUE_MS = 35 * 60_000L

  private val lock = Any()
  private val executor = Executors.newSingleThreadExecutor { task ->
    Thread(task, "hbots-laptopwatch").apply { isDaemon = true }
  }

  val channel = ChannelSpec(
    CHANNEL_ID,
    "Laptop offline",
    "Tells you when hbots cannot reach your laptop for 10 minutes",
    NotificationManager.IMPORTANCE_HIGH,
  )

  private fun alarmIntent(context: Context, flags: Int): PendingIntent? = PendingIntent.getBroadcast(
    context,
    REQUEST_CODE,
    Intent(context, LaptopWatchReceiver::class.java).setAction(LAPTOP_WATCH_ACTION),
    flags or PendingIntent.FLAG_IMMUTABLE,
  )

  private fun prefs(context: Context) = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE)

  /** Changes on every phone boot; elapsedRealtime values from another boot mean nothing. */
  private fun bootCount(context: Context): Int =
    runCatching { Settings.Global.getInt(context.contentResolver, Settings.Global.BOOT_COUNT, -1) }.getOrDefault(-1)

  /** True when the active network is metered or cellular (5G/LTE/hotspot); false if unknown. */
  private fun isMeteredOrCellular(context: Context): Boolean = runCatching {
    val manager = context.getSystemService(ConnectivityManager::class.java) ?: return false
    val network = manager.activeNetwork ?: return false
    val caps = manager.getNetworkCapabilities(network) ?: return false
    !caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_NOT_METERED) ||
      caps.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR)
  }.getOrDefault(false)

  /** True while the screen is interactive; defaults to true if unknown. */
  private fun isScreenInteractive(context: Context): Boolean = runCatching {
    context.getSystemService(PowerManager::class.java)?.isInteractive ?: true
  }.getOrDefault(true)

  private fun steadyCheckEveryMs(context: Context): Long =
    LaptopWatchModel.steadyCheckIntervalMs(isMeteredOrCellular(context), isScreenInteractive(context))

  /**
   * Starts the check chain (app open, sign-in, boot, app update) unless a live alarm is already
   * set. Also refreshes the cached server address and creates the channel, so it can be set up
   * in settings before the first alert.
   */
  fun ensureScheduled(context: Context) = synchronized(lock) {
    if (!SessionSource.isStored(context)) return@synchronized
    SessionSource.read(context)?.let { session ->
      val prefs = prefs(context)
      if (prefs.getString("baseUrl", null) != session.httpBaseUrl) {
        // Another server: forget what the old one's answers showed.
        prefs.edit().putString("baseUrl", session.httpBaseUrl).remove("behindEdge").apply()
      }
    }
    runCatching { NotifyChannels.create(context, channel, null) }
    val prefs = prefs(context)
    val nextAt = prefs.getLong("nextAt", 0)
    val live = alarmIntent(context, PendingIntent.FLAG_NO_CREATE) != null &&
      prefs.getInt("alarmBoot", -2) == bootCount(context) &&
      nextAt > 0 && SystemClock.elapsedRealtime() <= nextAt + OVERDUE_MS
    if (!live) schedule(context, FIRST_CHECK_MS)
  }

  internal fun ensureAsync(context: Context, done: () -> Unit = {}) {
    executor.execute {
      try {
        ensureScheduled(context)
      } catch (error: Throwable) {
        Log.w(TAG, "start failed ${error.javaClass.simpleName}")
      } finally {
        done()
      }
    }
  }

  private fun schedule(context: Context, delayMs: Long) {
    val alarm = context.getSystemService(AlarmManager::class.java) ?: return
    val pending = alarmIntent(context, PendingIntent.FLAG_UPDATE_CURRENT) ?: return
    val at = SystemClock.elapsedRealtime() + delayMs
    runCatching {
      alarm.setAndAllowWhileIdle(AlarmManager.ELAPSED_REALTIME_WAKEUP, at, pending)
      prefs(context).edit().putLong("nextAt", at).putInt("alarmBoot", bootCount(context)).commit()
    }.onFailure { Log.w(TAG, "alarm failed ${it.javaClass.simpleName}") }
  }

  /** Sign-out, revoke or no session: no laptop to watch. App open or sign-in starts it again. */
  fun stop(context: Context) = synchronized(lock) {
    val pending = alarmIntent(context, PendingIntent.FLAG_NO_CREATE)
    if (pending != null) {
      runCatching { context.getSystemService(AlarmManager::class.java)?.cancel(pending) }
      pending.cancel()
    }
    prefs(context).edit().clear().commit()
    cancelNotice(context)
    // Signed out: the channel goes too (wipe deletes it, but a start queued before the session
    // key was removed can have made it again).
    runCatching { context.getSystemService(NotificationManager::class.java)?.deleteNotificationChannel(CHANNEL_ID) }
  }

  /**
   * A frame from the laptop reached the app (android-laptop-watch-proof). With nothing on record,
   * the next alarm check is put off to [LaptopWatchModel.CHECK_EVERY_MS] from now, so a phone using
   * hbots is not woken to ask the laptop what the open socket already shows. With a failure streak or
   * an alert on record, only a real check ends it, so that check is brought to within a minute.
   */
  fun noteReachable(context: Context) = synchronized(lock) {
    if (!SessionSource.isStored(context)) return@synchronized
    val now = SystemClock.elapsedRealtime()
    // A failure on record stays until a real check passes: the frame may predate the outage.
    val clean = load(context) == LaptopWatchState()
    val prefs = prefs(context)
    val nextAt = if (prefs.getInt("alarmBoot", -2) == bootCount(context)) prefs.getLong("nextAt", 0) else 0L
    val checkEveryMs = steadyCheckEveryMs(context)
    val at = LaptopWatchModel.checkAfterProof(nextAt, now, clean, checkEveryMs) ?: return@synchronized
    schedule(context, at - now)
  }

  /** [noteReachable] off the JS thread, after any check in progress. */
  internal fun noteReachableAsync(context: Context) {
    executor.execute { runCatching { noteReachable(context) }.onFailure { Log.w(TAG, "proof failed ${it.javaClass.simpleName}") } }
  }

  /** [stop] off the caller's thread: a check in progress holds the lock for up to 15 s. */
  internal fun stopAsync(context: Context) {
    executor.execute { runCatching { stop(context) }.onFailure { Log.w(TAG, "stop failed ${it.javaClass.simpleName}") } }
  }

  /** One check, run off the main thread by the alarm receiver. */
  fun runCheck(context: Context) = synchronized(lock) {
    if (!SessionSource.isStored(context)) {
      stop(context)
      return@synchronized
    }
    val baseUrl = prefs(context).getString("baseUrl", null)
      ?: SessionSource.read(context)?.httpBaseUrl?.also { prefs(context).edit().putString("baseUrl", it).apply() }
    if (baseUrl == null) {
      // A session is stored but could not be read (Keystore or parse error): not a sign-out.
      // Keep the outage state and try again later.
      Log.i(TAG, "session unreadable, check skipped")
      schedule(context, steadyCheckEveryMs(context))
      return@synchronized
    }
    val prefs = prefs(context)
    val observation = LaptopProbe.observe(context, baseUrl, prefs.getBoolean("behindEdge", true)) { edge ->
      prefs.edit().putBoolean("behindEdge", edge).apply()
    }
    val checkEveryMs = steadyCheckEveryMs(context)
    val step = LaptopWatchModel.reduce(
      load(context),
      observation,
      SystemClock.elapsedRealtime(),
      System.currentTimeMillis(),
      checkEveryMs = checkEveryMs,
    )
    // Notifications off: the outage stays unannounced, so turning them on mid-outage still shows it.
    val posted = step.notify && postNotice(context, step.state.sinceWall)
    save(context, if (step.notify && !posted) step.state.copy(alerted = false) else step.state)
    Log.i(TAG, "check $observation fails=${step.state.fails}/${step.state.consecutive} notify=${step.notify} next=${step.nextDelayMs}ms")
    if (step.clear) cancelNotice(context)
    schedule(context, step.nextDelayMs)
  }

  internal fun runAsync(context: Context, done: () -> Unit) {
    executor.execute {
      try {
        runCheck(context)
      } catch (error: Throwable) {
        Log.w(TAG, "check crashed ${error.javaClass.simpleName}")
        // Keep the chain alive whatever went wrong.
        runCatching { schedule(context, steadyCheckEveryMs(context)) }
      } finally {
        done()
      }
    }
  }

  private fun load(context: Context): LaptopWatchState {
    val prefs = prefs(context)
    val alerted = prefs.getBoolean("alerted", false)
    // Uptime restarts at 0 on a phone reboot: start the timing again, keep whether this outage
    // was announced.
    if (prefs.getInt("stateBoot", -2) != bootCount(context)) return LaptopWatchState(alerted = alerted)
    return LaptopWatchState(
      firstFailAt = prefs.getLong("firstFailAt", 0),
      lastFailAt = prefs.getLong("lastFailAt", 0),
      fails = prefs.getInt("fails", 0),
      consecutive = prefs.getInt("consecutive", 0),
      consecutiveSince = prefs.getLong("consecutiveSince", 0),
      sinceWall = prefs.getLong("sinceWall", 0),
      alerted = alerted,
    )
  }

  private fun save(context: Context, state: LaptopWatchState) {
    prefs(context).edit()
      .putInt("stateBoot", bootCount(context))
      .putLong("firstFailAt", state.firstFailAt)
      .putLong("lastFailAt", state.lastFailAt)
      .putInt("fails", state.fails)
      .putInt("consecutive", state.consecutive)
      .putLong("consecutiveSince", state.consecutiveSince)
      .putLong("sinceWall", state.sinceWall)
      .putBoolean("alerted", state.alerted)
      .commit()
  }

  /** True when the notice was handed to Android. */
  private fun postNotice(context: Context, since: Long): Boolean {
    if (!NotificationSender.canPost(context)) {
      Log.i(TAG, "laptop offline, but notifications are off")
      return false
    }
    runCatching { NotifyChannels.create(context, channel, null) }
    val time = android.text.format.DateFormat.getTimeFormat(context).format(Date(since))
    val launch = context.packageManager.getLaunchIntentForPackage(context.packageName)
      ?.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP)
    val open = launch?.let {
      PendingIntent.getActivity(context, NOTIFICATION_ID, it, PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
    }
    val text = LaptopWatchText.body(time)
    val notification = NotificationCompat.Builder(context, CHANNEL_ID)
      .setSmallIcon(R.drawable.ic_stat_hbots)
      .setColor(0xFFC9C9C5.toInt())
      .setContentTitle(LaptopWatchText.TITLE)
      .setContentText(text)
      .setStyle(NotificationCompat.BigTextStyle().bigText(text))
      .setCategory(NotificationCompat.CATEGORY_ERROR)
      .setPriority(NotificationCompat.PRIORITY_HIGH)
      .setOnlyAlertOnce(true)
      .setAutoCancel(true)
      .apply { if (open != null) setContentIntent(open) }
      .build()
    return runCatching { NotificationManagerCompat.from(context).notify(NOTIFICATION_TAG, NOTIFICATION_ID, notification) }
      .onFailure { Log.w(TAG, "post failed ${it.javaClass.simpleName}") }
      .isSuccess
  }

  private fun cancelNotice(context: Context) {
    runCatching { NotificationManagerCompat.from(context).cancel(NOTIFICATION_TAG, NOTIFICATION_ID) }
  }
}

object LaptopWatchText {
  const val TITLE = "Laptop offline for 10 minutes"

  fun body(since: String) = "hbots has not reached your laptop since $since. Open hbots to restart it."
}

class LaptopWatchReceiver : BroadcastReceiver() {
  override fun onReceive(context: Context, intent: Intent) {
    if (intent.action != LAPTOP_WATCH_ACTION) return
    val pending = goAsync()
    LaptopWatch.runAsync(context.applicationContext) { pending.finish() }
  }
}

/** Alarms do not survive a reboot or an app update: start the chain again. */
class LaptopWatchBootReceiver : BroadcastReceiver() {
  override fun onReceive(context: Context, intent: Intent) {
    when (intent.action) {
      Intent.ACTION_BOOT_COMPLETED, Intent.ACTION_MY_PACKAGE_REPLACED -> {
        val pending = goAsync()
        LaptopWatch.ensureAsync(context.applicationContext) { pending.finish() }
      }
    }
  }
}
