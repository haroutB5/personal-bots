package expo.modules.hbotswindow

import android.content.Context
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.util.Log
import android.view.View
import android.view.ViewGroup
import android.view.WindowManager
import androidx.activity.ComponentActivity
import androidx.activity.OnBackPressedCallback
import com.swmansion.rnscreens.Screen
import com.swmansion.rnscreens.ScreenStack
import com.swmansion.rnscreens.ScreenStackFragmentWrapper
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import java.util.concurrent.atomic.AtomicReference

/**
 * A Modal is its own window, and its host view still covers the screen while a sheet plays its
 * close motion. Both swallow taps meant for the screen beneath. This turns the window touchable
 * flag and the enabled flag of the host view and its content group off together so the taps fall through, and back on if the
 * sheet reopens. Both die with the Modal.
 */
class HbotsWindowModule : Module() {
  /** A view inside the focused chat's screen; Back pops that screen natively. Main thread only. */
  private var backViewTag: Int? = null
  private var backCallback: OnBackPressedCallback? = null
  /**
   * The view tag of the chat this module popped and JS has not yet taken off its own stack
   * (takeNativePop). Written on the main thread, taken on the JS thread.
   */
  private val pendingPop = AtomicReference<Int?>(null)

  override fun definition() = ModuleDefinition {
    Name("HbotsWindow")

    /**
     * Native-first Back (1.67.75): while JS names a focused chat (a view tag inside its screen),
     * Back pops that screen here at once, with the screen's own slide, instead of waiting for
     * JS to handle Back and commit the pop. null hands Back to JS again.
     *
     * The pop also tells JS at once (onNativeBack, and takeNativePop for a navigation that runs
     * first), so React Navigation drops the chat when the slide starts instead of after the
     * fragment is destroyed: a chat tapped during the slide must not land on the leaving route.
     */
    Events(NATIVE_BACK_EVENT)

    Function("takeNativePop") { pendingPop.getAndSet(null) }

    // A recreated activity (font scale, locale) has its own dispatcher: the callback registered
    // on the old one died with it, so register it again on whichever activity comes forward.
    // Re-adding also keeps it ahead of callbacks added while the app was in the background.
    OnActivityEntersForeground {
      val activity = appContext.currentActivity as? ComponentActivity
      val callback = backCallback
      if (activity != null && callback != null && backViewTag != null) {
        callback.remove()
        activity.onBackPressedDispatcher.addCallback(activity, callback)
        callback.isEnabled = true
      }
    }

    // A JS reload builds a new module: the old one's callback must not stay ahead of RN's.
    OnDestroy {
      val callback = backCallback
      backCallback = null
      backViewTag = null
      if (callback != null) Handler(Looper.getMainLooper()).post { callback.remove() }
    }

    Function("setNativeBack") { viewTag: Int? ->
      val activity = appContext.currentActivity as? ComponentActivity
      activity?.runOnUiThread { applyNativeBack(activity, viewTag) }
    }

    /** Sets whether the Modal holding the view takes touches. */
    Function("setTouchable") { viewTag: Int, touchable: Boolean ->
      val activity = appContext.currentActivity
      activity?.runOnUiThread {
        val view = appContext.findView<View>(viewTag)
        val decor = view?.rootView
        val params = decor?.layoutParams as? WindowManager.LayoutParams
        if (decor != null && params != null && decor.isAttachedToWindow && decor !== activity.window.decorView) {
          val host = findHost(activity.window.decorView, decor)
          host?.isEnabled = touchable
          (host as? ViewGroup)?.let { group ->
            for (index in 0 until group.childCount) group.getChildAt(index).isEnabled = touchable
          }
          val flags =
            if (touchable) params.flags and WindowManager.LayoutParams.FLAG_NOT_TOUCHABLE.inv()
            else params.flags or WindowManager.LayoutParams.FLAG_NOT_TOUCHABLE
          if (flags != params.flags) {
            params.flags = flags
            val manager = decor.context.getSystemService(Context.WINDOW_SERVICE) as WindowManager
            manager.updateViewLayout(decor, params)
          }
        }
      }
    }
  }

  private fun applyNativeBack(activity: ComponentActivity, viewTag: Int?) {
    backViewTag = viewTag
    val existing = backCallback
    if (viewTag == null) {
      existing?.isEnabled = false
      return
    }
    val callback =
      existing
        ?: object : OnBackPressedCallback(false) {
          override fun handleOnBackPressed() = onBack(this)
        }.also { backCallback = it }
    // The dispatcher runs the newest enabled callback first: add it again so it stays ahead of
    // React Native's own (which sends Back to JS).
    callback.remove()
    activity.onBackPressedDispatcher.addCallback(activity, callback)
    callback.isEnabled = true
  }

  private fun onBack(callback: OnBackPressedCallback) {
    val at = SystemClock.uptimeMillis()
    val tag = backViewTag
    val screen = tag?.let { appContext.findView<View>(it) }?.let(::screenOf)
    val stack = screen?.container as? ScreenStack
    val wrapper = screen?.fragmentWrapper as? ScreenStackFragmentWrapper
    if (tag != null && screen != null && stack != null && wrapper != null && stack.topScreen === screen && wrapper.canNavigateBack()) {
      // Until JS names a chat again, Back goes to JS: a second Back during the slide included.
      backViewTag = null
      callback.isEnabled = false
      Log.i(BACK_TAG, "native pop at $at")
      wrapper.dismissFromContainer()
      pendingPop.set(tag)
      sendEvent(NATIVE_BACK_EVENT, mapOf("viewTag" to tag))
      return
    }
    Log.i(BACK_TAG, "to js at $at")
    // Hand this one Back to JS (React Native's callback is next once ours is off), then stay
    // armed: the chat is still the one JS named, so the next Back may pop natively again.
    callback.isEnabled = false
    (appContext.currentActivity as? ComponentActivity)?.onBackPressedDispatcher?.onBackPressed()
    callback.isEnabled = backViewTag != null
  }

  private fun screenOf(view: View): Screen? {
    var current: View? = view
    while (current != null) {
      if (current is Screen) return current
      current = current.parent as? View
    }
    return null
  }

  private fun findHost(root: View, dialogDecor: View): View? {
    if (root.javaClass.simpleName == "ReactModalHostView") {
      val content = (root as? ViewGroup)?.takeIf { it.childCount > 0 }?.getChildAt(0)
      return if (content?.rootView === dialogDecor) root else null
    }
    if (root is ViewGroup) {
      for (index in 0 until root.childCount) {
        val found = findHost(root.getChildAt(index), dialogDecor)
        if (found != null) return found
      }
    }
    return null
  }

  private companion object {
    const val BACK_TAG = "HBotsBack"
    const val NATIVE_BACK_EVENT = "onNativeBack"
  }
}
