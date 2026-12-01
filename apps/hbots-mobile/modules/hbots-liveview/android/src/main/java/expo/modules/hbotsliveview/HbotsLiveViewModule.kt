package expo.modules.hbotsliveview

import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition

/**
 * The Computer tab's live view. The view owns the WebSocket and the frames;
 * JavaScript passes the URL, whether the socket should run, and input JSON.
 * The hosting screen sets FLAG_SECURE while the tab is mounted.
 */
class HbotsLiveViewModule : Module() {
  override fun definition() = ModuleDefinition {
    Name("HbotsLiveView")

    View(HbotsLiveView::class) {
      Prop("url") { view: HbotsLiveView, url: String? ->
        view.sourceUrl = url ?: ""
      }
      Prop("mode") { view: HbotsLiveView, mode: String ->
        view.mode = mode
      }
      Prop("paused") { view: HbotsLiveView, paused: Boolean ->
        view.paused = paused
      }
      Prop("attemptKey") { view: HbotsLiveView, key: Int ->
        view.attemptKey = key
      }
      Prop("interactive") { view: HbotsLiveView, interactive: Boolean ->
        view.interactive = interactive
      }
      Prop("fitAlign") { view: HbotsLiveView, align: String? ->
        view.fitAlign = align ?: "center"
      }

      Events(
        "onLiveOpen",
        "onFrame",
        "onRejected",
        "onHidden",
        "onFocusChanged",
        "onClosed",
        "onViewState",
        "onControl",
        "onInputRefused",
        "onScrollEndWanted",
      )

      AsyncFunction("send") { view: HbotsLiveView, message: String ->
        view.send(message)
      }

      AsyncFunction("setZoom") { view: HbotsLiveView, scale: Double, x: Double, y: Double ->
        view.setZoom(scale, x, y)
      }
    }

    /**
     * Full screen turns rotation on (landscape fills the screen); closing it
     * puts the app back to portrait. The manifest keeps portrait for the rest
     * of the app, and MainActivity handles orientation changes itself, so a
     * turn never recreates the activity.
     */
    Function("setRotationAllowed") { allowed: Boolean ->
      val activity = appContext.currentActivity ?: return@Function false
      activity.runOnUiThread {
        activity.requestedOrientation = LiveRotation.requestedOrientation(allowed)
      }
      true
    }
  }
}
