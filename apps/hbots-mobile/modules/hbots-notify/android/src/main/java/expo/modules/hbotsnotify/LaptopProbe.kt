package expo.modules.hbotsnotify

import android.content.Context
import android.net.ConnectivityManager
import android.net.NetworkCapabilities
import android.util.Log
import java.util.concurrent.TimeUnit
import okhttp3.OkHttpClient
import okhttp3.Request

/** One HTTP answer, or `status == null` when none came (DNS, connect, timeout). */
data class ProbeAnswer(
  val status: Int?,
  val body: String?,
  /** The answer came through Cloudflare's edge (a `cf-ray` header). */
  val edge: Boolean = false,
)

/**
 * One reachability check of the paired laptop: an anonymous GET of
 * `<base>/api/personal/client-compat`, the hbots server's open version handshake. No session
 * token is sent and no other host is contacted.
 *
 * Only a 2xx carrying the handshake's own `minimumNativeVersion` field proves the laptop's
 * server answered. A relay or tunnel error (HTML or its own JSON, 502/530) is a failure.
 *
 * No answer at all (timeout, DNS, refused) is ambiguous: a hung laptop behind a live tunnel
 * times out, but so does the phone on a weak train signal while Android still calls its network
 * validated. When the server is known to sit behind Cloudflare's edge, the phone then asks the
 * same host for `/cdn-cgi/trace`, which the edge answers itself: any HTTP answer there proves the
 * phone's own path works and the laptop is the one not answering; no answer there means the
 * check says nothing (UNKNOWN). A server reached directly (Tailscale Serve) has no edge to ask,
 * so no answer there counts as a failure.
 *
 * Both calls fit in the ~10 s of network an allow-while-idle alarm gets in Doze.
 *
 * A check counts only while Android says the phone has a validated internet connection this app
 * may use; otherwise it says nothing either.
 */
object LaptopProbe {
  private const val TAG = "HbotsLaptopWatch"
  const val COMPAT_PATH = "/api/personal/client-compat"
  const val CANARY_PATH = "/cdn-cgi/trace"

  /**
   * The server writes `serverVersion` and then `android.minimumNativeVersion` first
   * (clientCompatRoute.ts), so the marker sits in the first hundred bytes of the body.
   */
  private const val MARKER = "\"minimumNativeVersion\""
  private const val MAX_BODY_BYTES = 8192L
  private const val USER_AGENT = "hbots-laptopwatch"

  fun classify(
    phoneOnline: Boolean,
    behindEdge: Boolean = true,
    canary: () -> ProbeAnswer = { ProbeAnswer(null, null) },
    answer: () -> ProbeAnswer,
  ): LaptopObservation {
    if (!phoneOnline) return LaptopObservation.UNKNOWN
    val got = answer()
    val status = got.status ?: return when {
      !behindEdge -> LaptopObservation.UNREACHABLE
      canary().status != null -> LaptopObservation.UNREACHABLE
      else -> LaptopObservation.UNKNOWN
    }
    val ok = status in 200..299 && got.body?.contains(MARKER) == true
    return if (ok) LaptopObservation.REACHABLE else LaptopObservation.UNREACHABLE
  }

  private fun client(callSeconds: Long) =
    base.newBuilder().callTimeout(callSeconds, TimeUnit.SECONDS).build()

  private val base by lazy {
    OkHttpClient.Builder()
      .connectTimeout(4, TimeUnit.SECONDS)
      .readTimeout(5, TimeUnit.SECONDS)
      .callTimeout(6, TimeUnit.SECONDS)
      .followRedirects(false)
      .followSslRedirects(false)
      .build()
  }
  private val main by lazy { client(6) }
  private val quick by lazy { client(3) }

  private fun get(http: OkHttpClient, url: String): ProbeAnswer = try {
    val request = Request.Builder().url(url)
      .header("Cache-Control", "no-store")
      .header("User-Agent", USER_AGENT)
      .get().build()
    http.newCall(request).execute().use { response ->
      val body = response.body?.source()?.let { source ->
        source.request(MAX_BODY_BYTES)
        source.buffer.readUtf8(minOf(source.buffer.size, MAX_BODY_BYTES))
      }
      ProbeAnswer(response.code, body, edge = response.header("cf-ray") != null)
    }
  } catch (error: Throwable) {
    Log.i(TAG, "check failed ${error.javaClass.simpleName}")
    ProbeAnswer(null, null)
  }

  /** `https://host[:port]` of the paired server, so the canary never leaves that host. */
  internal fun origin(baseUrl: String): String? =
    Regex("^(https://[^/?#]+)").find(baseUrl)?.groupValues?.get(1)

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

  /**
   * [behindEdge] is what the last HTTP answer showed (true until one came: the usual pairing is a
   * Cloudflare tunnel); [onAnswer] reports each new HTTP answer's edge flag to be remembered.
   */
  fun observe(context: Context, baseUrl: String, behindEdge: Boolean, onAnswer: (edge: Boolean) -> Unit): LaptopObservation =
    classify(
      phoneOnline(context),
      behindEdge,
      canary = { origin(baseUrl)?.let { get(quick, it + CANARY_PATH) } ?: ProbeAnswer(null, null) },
    ) { get(main, baseUrl.trimEnd('/') + COMPAT_PATH).also { if (it.status != null) onAnswer(it.edge) } }
}
