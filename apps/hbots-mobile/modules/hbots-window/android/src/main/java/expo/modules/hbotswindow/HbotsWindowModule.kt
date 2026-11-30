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

  override fun definition() = ModuleDefinition {
    Name("HbotsWindow")

    /**
     * Native-first Back (1.67.75): while JS names a focused chat (a view tag inside its screen),
     * Back pops that screen here at once, with the screen's own slide, instead of waiting for
     * JS to handle Back and commit the pop. null hands Back to JS again.
     */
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
          // The activity of the moment, never the one this was made for: a recreated activity
          // (font scale, locale) gets the same callback, and a dead one's dispatcher runs nothing.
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
    val screen = backViewTag?.let { appContext.findView<View>(it) }?.let(::screenOf)
    val stack = screen?.container as? ScreenStack
    val wrapper = screen?.fragmentWrapper as? ScreenStackFragmentWrapper
    // Until JS names a chat again, Back goes to JS: a second Back during the slide included.
    backViewTag = null
    callback.isEnabled = false
    if (screen != null && stack != null && wrapper != null && stack.topScreen === screen && wrapper.canNavigateBack()) {
      Log.i(BACK_TAG, "native pop at $at")
      wrapper.dismissFromContainer()
      return
    }
    Log.i(BACK_TAG, "to js at $at")
    (appContext.currentActivity as? ComponentActivity)?.onBackPressedDispatcher?.onBackPressed()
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
  }
}
