package expo.modules.hbotsliveview

import android.content.pm.ActivityInfo

/** What the activity asks for while the full-screen live view is open, and after. */
object LiveRotation {
  /**
   * Open: follow the phone's sensor (portrait and both landscapes, not upside
   * down), also when auto-rotate is off, so turning the phone always fills
   * the screen. Closed: portrait, as the manifest says for the rest of the app.
   */
  fun requestedOrientation(allowed: Boolean): Int =
    if (allowed) ActivityInfo.SCREEN_ORIENTATION_SENSOR else ActivityInfo.SCREEN_ORIENTATION_PORTRAIT
}
