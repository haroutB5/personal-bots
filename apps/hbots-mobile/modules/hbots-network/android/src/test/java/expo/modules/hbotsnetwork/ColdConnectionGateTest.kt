package expo.modules.hbotsnetwork

import java.net.Socket
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import okhttp3.Call
import okhttp3.Callback
import okhttp3.Connection
import okhttp3.Handshake
import okhttp3.Interceptor
import okhttp3.Protocol
import okhttp3.Request
import okhttp3.Response
import okhttp3.Route
import okio.Timeout
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test

class ColdConnectionGateTest {
  private val key = "tunnel.example.com:443"

  @Before
  fun reset() = ColdConnectionGate.resetForTest()

  @After
  fun resetAfter() = ColdConnectionGate.resetForTest()

  /** Runs `before` on its own thread, as OkHttp's dispatcher would, and says when it returned. */
  private fun follower(maxWaitMs: Long = 3_000L, canceled: () -> Boolean = { false }): Thread {
    val thread = Thread { ColdConnectionGate.before(key, maxWaitMs, canceled) }
    thread.start()
    return thread
  }

  private fun request(url: String, build: Request.Builder.() -> Unit = {}): Request =
    Request.Builder().url(url).apply(build).build()

  @Test
  fun sharesHttpsCallsButNotSocketsOrThePreconnect() {
    assertEquals(key, ColdConnectionGate.keyOf(request("https://tunnel.example.com/api/x")))
    assertEquals(
      "tunnel.example.com:8443",
      ColdConnectionGate.keyOf(request("https://tunnel.example.com:8443/")),
    )
    assertNull(ColdConnectionGate.keyOf(request("http://192.168.1.20:3773/api/x")))
    assertNull(
      ColdConnectionGate.keyOf(
        request("https://tunnel.example.com/ws") { header("Upgrade", "websocket") },
      ),
    )
    assertNull(
      ColdConnectionGate.keyOf(
        request("https://tunnel.example.com/.well-known/t3/environment") {
          tag(ColdConnectionGate.OwnConnection::class.java, ColdConnectionGate.OwnConnection)
        },
      ),
    )
  }

  @Test
  fun aCallBehindAConnectingOneWaitsForItsConnection() {
    val lead = ColdConnectionGate.before(key)
    assertNotNull(lead)
    val held = follower()
    held.join(200)
    assertTrue("held while the first call connects", held.isAlive)
    ColdConnectionGate.connected(key, Protocol.HTTP_2)
    held.join(1_000)
    assertFalse("goes once the connection is up", held.isAlive)
    // With nothing connecting, the next call goes at once (as the next leader).
    assertNotNull(ColdConnectionGate.before(key, 3_000L))
  }

  @Test
  fun heldCallsGoWhenTheCallAheadEndsWithoutAConnection() {
    val lead = ColdConnectionGate.before(key)!!
    val held = listOf(follower(), follower(), follower())
    held.forEach { it.join(100) }
    assertTrue(held.all { it.isAlive })
    ColdConnectionGate.after(key, lead)
    held.forEach { it.join(1_000) }
    assertTrue(held.none { it.isAlive })
  }

  @Test
  fun aHeldCallWaitsNoLongerThanItsBound() {
    ColdConnectionGate.before(key)
    val started = System.nanoTime()
    ColdConnectionGate.before(key, maxWaitMs = 150L)
    val waitedMs = TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - started)
    assertTrue("waited $waitedMs ms", waitedMs in 140L..1_000L)
  }

  @Test
  fun aCanceledCallStopsWaiting() {
    ColdConnectionGate.before(key)
    val canceled = AtomicBoolean(false)
    val held = follower { canceled.get() }
    held.join(150)
    assertTrue(held.isAlive)
    canceled.set(true)
    held.join(500)
    assertFalse(held.isAlive)
  }

  @Test
  fun theKillSwitchLetsEveryCallGo() {
    ColdConnectionGate.before(key)
    val held = follower()
    held.join(100)
    assertTrue(held.isAlive)
    ColdConnectionGate.setEnabled(false)
    held.join(500)
    assertFalse("turning it off releases held calls", held.isAlive)
    assertNull("off: no call leads", ColdConnectionGate.before(key))
    assertNull(ColdConnectionGate.before(key, maxWaitMs = 3_000L))
  }

  @Test
  fun aHostThatAnsweredHttp1HoldsNothing() {
    ColdConnectionGate.before(key)
    ColdConnectionGate.connected(key, Protocol.HTTP_1_1)
    assertNull(ColdConnectionGate.before(key))
    val started = System.nanoTime()
    assertNull(ColdConnectionGate.before(key))
    assertTrue(TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - started) < 100L)
  }

  /** Both interceptors as OkHttp runs them: the first call connects slowly, the second shares. */
  @Test
  fun throughTheInterceptorsTheSecondCallTakesTheFirstCallsConnection() {
    val connectFirst = CountDownLatch(1)
    val order = java.util.Collections.synchronizedList(mutableListOf<String>())
    fun call(name: String, connect: () -> Unit) = Thread {
      val request = request("https://tunnel.example.com/api/$name")
      val network =
        FakeChain(request, FakeConnection(Protocol.HTTP_2)) {
          order.add("$name sent")
          ok(it)
        }
      val app =
        FakeChain(request, null) {
          connect()
          ColdConnectionGate.releaseOnConnected.intercept(network)
        }
      ColdConnectionGate.holdBehindConnecting.intercept(app).close()
    }
    val first =
      call("first") {
        connectFirst.await(2, TimeUnit.SECONDS)
        order.add("first connected")
      }
    first.start()
    Thread.sleep(50)
    val second = call("second") { order.add("second connected") }
    second.start()
    second.join(200)
    assertTrue("the second call waits for the first one's connection", second.isAlive)
    assertTrue(order.isEmpty())
    connectFirst.countDown()
    first.join(1_000)
    second.join(1_000)
    assertFalse(first.isAlive || second.isAlive)
    assertEquals(4, order.size)
    assertEquals("first connected", order[0])
    assertTrue(order.containsAll(listOf("first sent", "second connected", "second sent")))
  }

  private fun ok(request: Request): Response =
    Response.Builder().request(request).protocol(Protocol.HTTP_2).code(200).message("OK").build()

  private class FakeConnection(private val protocol: Protocol) : Connection {
    override fun route(): Route = throw UnsupportedOperationException()

    override fun socket(): Socket = throw UnsupportedOperationException()

    override fun handshake(): Handshake? = null

    override fun protocol(): Protocol = protocol
  }

  private class FakeCall(private val request: Request) : Call {
    override fun request() = request

    override fun execute(): Response = throw UnsupportedOperationException()

    override fun enqueue(responseCallback: Callback) = throw UnsupportedOperationException()

    override fun cancel() {}

    override fun isExecuted() = true

    override fun isCanceled() = false

    override fun timeout() = Timeout.NONE

    override fun clone(): Call = this
  }

  private class FakeChain(
    private val request: Request,
    private val connection: Connection?,
    private val next: (Request) -> Response,
  ) : Interceptor.Chain {
    override fun request() = request

    override fun proceed(request: Request) = next(request)

    override fun connection() = connection

    override fun call(): Call = FakeCall(request)

    override fun connectTimeoutMillis() = 3_000

    override fun withConnectTimeout(timeout: Int, unit: TimeUnit) = this

    override fun readTimeoutMillis() = 30_000

    override fun withReadTimeout(timeout: Int, unit: TimeUnit) = this

    override fun writeTimeoutMillis() = 30_000

    override fun withWriteTimeout(timeout: Int, unit: TimeUnit) = this
  }
}
