package expo.modules.hbotssecure

import android.net.Uri
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.view.Window
import android.view.WindowManager
import androidx.fragment.app.DialogFragment
import androidx.fragment.app.FragmentActivity
import com.facebook.react.bridge.ReactContext
import com.facebook.react.interfaces.ExtraWindowEventListener
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import java.io.File
import java.io.InputStream
import java.util.concurrent.Executors
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.asCoroutineDispatcher

/**
 * One thread each for chat-copy reads and writes, for the whole process. A save of a large
 * chat can then never hold up the read of the chat being opened, or any other module call
 * on the shared async queue. Writes stay in order on theirs.
 */
private object CacheQueues {
  private fun single(name: String) =
    CoroutineScope(
      SupervisorJob() +
        Executors.newSingleThreadExecutor { task -> Thread(task, name).apply { isDaemon = true } }
          .asCoroutineDispatcher(),
    )

  val read = single("hbots-cache-read")
  val write = single("hbots-cache-write")
}

/** The tag React Native gives the dialog of `Alert.alert` (DialogModule.FRAGMENT_TAG, internal there). */
private const val ALERT_TAG = "com.facebook.catalyst.react.dialog.DialogModule"

/**
 * FLAG_SECURE while a secret or sign-in card is on screen, and for the whole
 * life of the activity while the app lock is on (see [shieldFor]). It also
 * encrypts the offline cache (see [CacheCrypto]).
 */
class HbotsSecureModule : Module() {
  // Written on the JS thread, read on the UI thread.
  @Volatile private var secure = false
  @Volatile private var blankInRecents = false
  private val mainHandler = Handler(Looper.getMainLooper())
  private val setWindowSecure: (Window, Boolean) -> Unit = { window, on ->
    if (on) {
      window.addFlags(WindowManager.LayoutParams.FLAG_SECURE)
    } else {
      window.clearFlags(WindowManager.LayoutParams.FLAG_SECURE)
    }
  }
  private val extraWindows = ExtraWindows(setWindowSecure)
  private val windowListener =
    object : ExtraWindowEventListener {
      override fun onExtraWindowCreate(window: Window) = extraWindows.created(window)

      override fun onExtraWindowDestroy(window: Window) = extraWindows.destroyed(window)
    }

  /**
   * On the UI thread, with the newest state read there, so two quick calls cannot land
   * out of order. Runs with no activity too: the Modals' shield must still follow.
   */
  private fun apply() {
    val run = Runnable {
      val activity = appContext.currentActivity
      applyShield(
        shield = shieldFor(secureScreen = secure, appLockOn = blankInRecents),
        activityWindow = activity?.window,
        extraWindows = extraWindows,
        setSecure = setWindowSecure,
        setRecentsScreenshotAllowed =
          if (activity != null && Build.VERSION.SDK_INT >= 33) {
            { allowed -> activity.setRecentsScreenshotEnabled(allowed) }
          } else {
            null
          },
      )
    }
    if (Looper.myLooper() == Looper.getMainLooper()) run.run() else mainHandler.post(run)
  }

  private fun open(uri: String): InputStream {
    if (uri.startsWith("content://")) {
      val resolver = appContext.reactContext?.contentResolver ?: throw java.io.IOException("no context")
      return resolver.openInputStream(Uri.parse(uri)) ?: throw java.io.IOException("no stream")
    }
    return File(Uri.parse(uri).path ?: uri).inputStream()
  }

  private fun pathOf(value: String): String =
    if (value.startsWith("file://")) Uri.parse(value).path ?: value else value

  override fun definition() = ModuleDefinition {
    Name("HbotsSecure")

    // React Native reports each Modal's window here when it opens and closes.
    OnCreate { (appContext.reactContext as? ReactContext)?.addExtraWindowEventListener(windowListener) }

    OnDestroy { (appContext.reactContext as? ReactContext)?.removeExtraWindowEventListener(windowListener) }

    Function("setSecure") { value: Boolean ->
      secure = value
      apply()
    }

    Function("setRecentsBlanked") { blank: Boolean ->
      blankInRecents = blank
      apply()
    }

    // An open Alert is its own window, so it stays usable over the lock screen. It closes as a
    // dismissal, never as one of its buttons. State loss is fine: the app is usually behind by now.
    Function("dismissAlerts") {
      mainHandler.post {
        val activity = appContext.currentActivity as? FragmentActivity
        val alert = activity?.supportFragmentManager?.findFragmentByTag(ALERT_TAG) as? DialogFragment
        alert?.dismissAllowingStateLoss()
      }
      Unit
    }

    // A recreated activity has a fresh window; shield it again as soon as it is in front.
    OnActivityEntersForeground {
      apply()
    }

    AsyncFunction("writeEncryptedTextAsync") { path: String, text: String ->
      CacheCrypto.writeText(pathOf(path), text)
    }.runOnQueue(CacheQueues.write)

    AsyncFunction("readDecryptedText") { path: String -> CacheCrypto.readText(pathOf(path)) }
      .runOnQueue(CacheQueues.read)

    AsyncFunction("encryptFile") { sourceUri: String, destination: String ->
      try {
        CacheCrypto.encryptFile(open(sourceUri), pathOf(destination))
        true
      } catch (_: Exception) {
        File(pathOf(destination)).delete()
        false
      }
    }

    AsyncFunction("decryptFile") { source: String, destination: String ->
      CacheCrypto.decryptFile(pathOf(source), pathOf(destination))
    }

    Function("deleteCacheKey") { CacheCrypto.deleteKey() }

    // Files from before encryption: deleted, not served. Returns how many it removed.
    Function("purgeLegacyPlaintext") { directories: List<String> ->
      directories.sumOf { CacheCrypto.purgeUnencrypted(File(pathOf(it))) }
    }
  }
}
