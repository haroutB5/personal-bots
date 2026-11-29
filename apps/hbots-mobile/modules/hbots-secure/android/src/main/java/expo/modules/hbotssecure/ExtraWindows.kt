package expo.modules.hbotssecure

import java.util.Collections
import java.util.WeakHashMap

/**
 * The app's extra windows and the FLAG_SECURE they must carry. A React Native Modal is a
 * Dialog with its own window (the Computer tab's full screen, the sheets). React Native
 * copies the activity's FLAG_SECURE into that window only when the Modal opens, so a
 * password field or secret that turned the shield on while a Modal was already open
 * left the Modal's window open to screenshots and screen recording.
 *
 * Every call comes on the UI thread. Windows are held weakly: a Modal that goes away
 * without a destroy event is not kept alive here.
 */
class ExtraWindows<W : Any>(private val setSecure: (W, Boolean) -> Unit) {
  private val open: MutableSet<W> = Collections.newSetFromMap(WeakHashMap())
  private var secure = false

  /** A Modal opened: give it the shield the activity has now. */
  fun created(window: W) {
    open.add(window)
    setSecure(window, secure)
  }

  fun destroyed(window: W) {
    open.remove(window)
  }

  /** The shield changed: every open Modal follows the activity. */
  fun apply(flagSecure: Boolean) {
    secure = flagSecure
    open.toList().forEach { setSecure(it, flagSecure) }
  }

  val count: Int
    get() = open.size
}
