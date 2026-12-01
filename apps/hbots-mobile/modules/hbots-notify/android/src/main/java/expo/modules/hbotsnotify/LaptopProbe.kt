package expo.modules.hbotsnotify

import android.content.Context
import android.net.ConnectivityManager
import android.net.NetworkCapabilities
import android.util.Log
import java.util.concurrent.TimeUnit
import okhttp3.OkHttpClient
import okhttp3.Request

/** One HTTP answer, or `status == null` when none came (DNS, connect, timeout). */
data class ProbeAnswer(val status: Int?, val body: String?)

/**
 * One reachability check of the paired laptop: an anonymous GET of
 * `<base>/api/personal/client-compat`, the hbots server's open version handshake. No session
 * token is sent and no other host is contacted.
 *
 * Only a 2xx carrying the handshake's own `minimumNativeVersion` field proves the laptop's
 * server answered. A relay or tunnel error page (HTML or its own JSON), a timeout or a refused
 * connection is a failure. A failure counts only while Android says the phone has a validated
 * internet connection this app may use; otherwise the check says nothing (UNKNOWN).
 */
object LaptopProbe {
  private const val TAG = "HbotsLaptopWatch"
  const val COMPAT_PATH = "/api/personal/client-compat"
  private const val MARKER = "\"minimumNativeVersion\""
  private const val MAX_BODY_BYTES = 8192L

  fun classify(phoneOnline: Boolean, answer: () -> ProbeAnswer): LaptopObservation {
    if (!phoneOnline) return LaptopObservation.UNKNOWN
    val got = answer()
    val status = got.status ?: return LaptopObservation.UNREACHABLE
    val ok = status in 200..299 && got.body?.contains(MARKER) == true
    return if (ok) LaptopObservation.REACHABLE else LaptopObservation.UNREACHABLE
  }

  private val client by lazy {
    OkHttpClient.Builder()
      .connectTimeout(5, TimeUnit.SECONDS)
      .readTimeout(8, TimeUnit.SECONDS)
      .callTimeout(10, TimeUnit.SECONDS)
      .followRedirects(false)
      .followSslRedirects(false)
      .build()
  }

  private fun get(url: String): ProbeAnswer = try {
    val request = Request.Builder().url(url).header("Cache-Control", "no-store").get().build()
    client.newCall(request).execute().use { response ->
      val body = response.body?.source()?.let { source ->
        source.request(MAX_BODY_BYTES)
        source.buffer.readUtf8(minOf(source.buffer.size, MAX_BODY_BYTES))
      }
      ProbeAnswer(response.code, body)
    }
  } catch (error: Throwable) {
    Log.i(TAG, "check failed ${error.javaClass.simpleName}")
    ProbeAnswer(null, null)
  }

  /**
   * Android validated the default network (it reached the internet), and this app may use it:
   * activeNetwork is null while Doze, app standby or Data Saver blocks the app.
   */
  private fun phoneOnline(context: Context): Boolean = runCatching {
    val manager = context.getSystemService(ConnectivityManager::class.java) ?: return false
    val network = manager.activeNetwork ?: return false
    val caps = manager.getNetworkCapabilities(network) ?: return false
    caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET) &&
      caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_VALIDATED)
  }.getOrDefault(false)

  fun observe(context: Context, baseUrl: String): LaptopObservation =
    classify(phoneOnline(context)) { get(baseUrl.trimEnd('/') + COMPAT_PATH) }
}
