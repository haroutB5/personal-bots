package expo.modules.hbotsnotify

import android.app.AlarmManager
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.os.SystemClock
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
 * JobService. Doze may hold the alarm back (about once per 9 to 15 minutes in deep idle), so in
 * deep sleep the alert can come later than 10 minutes, never sooner.
 */
object LaptopWatch {
  private const val TAG = "HbotsLaptopWatch"
  private const val REQUEST_CODE = 7301
  private const val PREFS = "hbots.laptopwatch"
  const val CHANNEL_ID = "laptop"
  const val NOTIFICATION_TAG = "hbots.laptop"
  const val NOTIFICATION_ID = 7301
  private const val FIRST_CHECK_MS = 60_000L

  private val lock = Any()
  private val executor = Executors.newSingleThreadExecutor()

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

  /** Starts the check chain unless an alarm is already set (app open, boot, app update). */
  fun ensureScheduled(context: Context) {
    if (alarmIntent(context, PendingIntent.FLAG_NO_CREATE) != null) return
    if (SessionSource.read(context) == null) return
    schedule(context, FIRST_CHECK_MS)
  }

  private fun schedule(context: Context, delayMs: Long) {
    val alarm = context.getSystemService(AlarmManager::class.java) ?: return
    val pending = alarmIntent(context, PendingIntent.FLAG_UPDATE_CURRENT) ?: return
    runCatching {
      alarm.setAndAllowWhileIdle(AlarmManager.ELAPSED_REALTIME_WAKEUP, SystemClock.elapsedRealtime() + delayMs, pending)
    }.onFailure { Log.w(TAG, "alarm failed ${it.javaClass.simpleName}") }
  }

  private fun stop(context: Context) {
    val pending = alarmIntent(context, PendingIntent.FLAG_NO_CREATE)
    if (pending != null) {
      runCatching { context.getSystemService(AlarmManager::class.java)?.cancel(pending) }
      pending.cancel()
    }
    save(context, LaptopWatchState())
    cancelNotice(context)
  }

  /** One check, run off the main thread by the alarm receiver. */
  fun runCheck(context: Context) = synchronized(lock) {
    val session = SessionSource.read(context)
    if (session == null) {
      // Signed out or never paired: no laptop to watch. App open or sign-in starts it again.
      stop(context)
      return@synchronized
    }
    val observation = LaptopProbe.observe(context, session.httpBaseUrl)
    val now = System.currentTimeMillis()
    val step = LaptopWatchModel.reduce(load(context), observation, now)
    save(context, step.state)
    Log.i(TAG, "check $observation fails=${step.state.fails} notify=${step.notify} next=${step.nextDelayMs}ms")
    if (step.notify) postNotice(context, step.state.firstFailAt)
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
        schedule(context, LaptopWatchModel.CHECK_EVERY_MS)
      } finally {
        done()
      }
    }
  }

  private fun load(context: Context): LaptopWatchState {
    val prefs = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
    return LaptopWatchState(
      firstFailAt = prefs.getLong("firstFailAt", 0),
      lastFailAt = prefs.getLong("lastFailAt", 0),
      fails = prefs.getInt("fails", 0),
      alerted = prefs.getBoolean("alerted", false),
    )
  }

  private fun save(context: Context, state: LaptopWatchState) {
    context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit()
      .putLong("firstFailAt", state.firstFailAt)
      .putLong("lastFailAt", state.lastFailAt)
      .putInt("fails", state.fails)
      .putBoolean("alerted", state.alerted)
      .commit()
  }

  private fun ensureChannel(context: Context) {
    val manager = context.getSystemService(NotificationManager::class.java) ?: return
    val created = NotificationChannel(channel.id, channel.name, channel.importance).apply {
      description = channel.description
    }
    manager.createNotificationChannel(created)
  }

  private fun postNotice(context: Context, since: Long) {
    if (!NotificationSender.canPost(context)) {
      Log.i(TAG, "laptop offline, but notifications are off")
      return
    }
    ensureChannel(context)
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
    runCatching { NotificationManagerCompat.from(context).notify(NOTIFICATION_TAG, NOTIFICATION_ID, notification) }
      .onFailure { Log.w(TAG, "post failed ${it.javaClass.simpleName}") }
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
        Thread {
          try {
            LaptopWatch.ensureScheduled(context.applicationContext)
          } finally {
            pending.finish()
          }
        }.start()
      }
    }
  }
}
