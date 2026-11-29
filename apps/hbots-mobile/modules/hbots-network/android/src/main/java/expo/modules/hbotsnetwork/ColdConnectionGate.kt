package expo.modules.hbotsnetwork

import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import okhttp3.Interceptor
import okhttp3.Protocol
import okhttp3.Request

/**
 * OkHttp gives every call that starts before a host's first connection is up a connection of
 * its own, then keeps the first HTTP/2 one and closes the rest after their TLS handshakes. A
 * cold start sent four of those over the slow link: about 12 KB down for nothing. This holds
 * a call while another call to the same host is still connecting, so it takes that connection.
 * A held call goes when that connection is up, when the call ahead ends without one, when it
 * is canceled, or after MAX_WAIT_MS, whichever is first; then it connects as it did before.
 */
object ColdConnectionGate {
  /** Longest a call waits for another's connection: the shared client's connect timeout. */
  const val MAX_WAIT_MS = 3_000L
  private const val CANCEL_CHECK_MS = 50L

  @Volatile
  var enabled = true
    private set

  /** A request that opens its own HTTP/1.1 connection on purpose (the socket's preconnect). */
  object OwnConnection

  /** The host:port with a call connecting now, and the latch its held calls wait on. */
  private val connecting = ConcurrentHashMap<String, CountDownLatch>()

  /** Hosts that answered HTTP/1.1: a connection there is not shared, so nothing waits for one. */
  private val unshared: MutableSet<String> = ConcurrentHashMap.newKeySet()

  /** The kill switch (`android-cold-connection-gate`). Turning it off lets every held call go. */
  fun setEnabled(on: Boolean): Boolean {
    enabled = on
    if (!on) {
      for (key in connecting.keys.toList()) connecting.remove(key)?.countDown()
    }
    return on
  }

  /**
   * Which calls share a connection: HTTPS, where OkHttp speaks HTTP/2. A WebSocket upgrade and
   * the preconnect speak HTTP/1.1 and keep their own, so they neither lead nor wait.
   */
  internal fun keyOf(request: Request): String? {
    val url = request.url
    if (!url.isHttps) return null
    if (request.header("Upgrade") != null) return null
    if (request.tag(OwnConnection::class.java) != null) return null
    return "${url.host}:${url.port}"
  }

  /**
   * Before a call to `key` connects. With no other call connecting there, it leads: the latch
   * it returns is released when its connection is up or it ends. Otherwise it waits for the
   * one ahead (see the class comment) and returns null.
   */
  internal fun before(
    key: String,
    maxWaitMs: Long = MAX_WAIT_MS,
    canceled: () -> Boolean = { false },
  ): CountDownLatch? {
    if (!enabled || key in unshared) return null
    val mine = CountDownLatch(1)
    val ahead = connecting.putIfAbsent(key, mine) ?: return mine
    val deadline = System.nanoTime() + TimeUnit.MILLISECONDS.toNanos(maxWaitMs)
    try {
      while (!canceled()) {
        val leftMs = TimeUnit.NANOSECONDS.toMillis(deadline - System.nanoTime())
        if (leftMs <= 0) break
        if (ahead.await(minOf(leftMs, CANCEL_CHECK_MS), TimeUnit.MILLISECONDS)) break
      }
    } catch (_: InterruptedException) {
      Thread.currentThread().interrupt()
    }
    return null
  }

  /** A connection to `key` is up: every call held for it goes and takes it. */
  internal fun connected(key: String, protocol: Protocol) {
    if (protocol != Protocol.HTTP_2 && protocol != Protocol.H2_PRIOR_KNOWLEDGE) unshared.add(key)
    connecting.remove(key)?.countDown()
  }

  /** The leading call ended (answered or failed): whatever still waits on it goes. */
  internal fun after(key: String, mine: CountDownLatch) {
    connecting.remove(key, mine)
    mine.countDown()
  }

  internal fun resetForTest() {
    enabled = true
    for (key in connecting.keys.toList()) connecting.remove(key)?.countDown()
    unshared.clear()
  }

  /** The shared client's application interceptor: waits, if needed, before the call connects. */
  val holdBehindConnecting = Interceptor { chain ->
    val request = chain.request()
    val key = keyOf(request)
    val mine = key?.let { before(it) { chain.call().isCanceled() } }
    try {
      chain.proceed(request)
    } finally {
      if (key != null && mine != null) after(key, mine)
    }
  }

  /** The shared client's network interceptor: runs once a call has its connection. */
  val releaseOnConnected = Interceptor { chain ->
    val request = chain.request()
    val key = keyOf(request)
    val connection = chain.connection()
    if (key != null && connection != null) connected(key, connection.protocol())
    chain.proceed(request)
  }
}
