package expo.modules.hbotsnetwork

/**
 * How often OkHttp pings each WebSocket, read by MainApplication's client builder at every
 * connect. OkHttp fails a socket whose pong is not back by the next ping, and on 3G a pong
 * waits behind a big frame still arriving: at 15 s about 700 KB of backlog killed the chat
 * socket mid-download. 30 s still drops a voice call on a silent link well inside its
 * 2-minute quiet timer. JS sets it from the server's kill switch (android-socket-ping-30s).
 */
object SocketPing {
  const val DEFAULT_SECONDS = 30L
  const val MIN_SECONDS = 5L
  const val MAX_SECONDS = 120L

  @Volatile
  var seconds: Long = DEFAULT_SECONDS
    private set

  /** Sets the interval for sockets opened from now on, kept within bounds; returns it. */
  fun set(requested: Long): Long {
    seconds = requested.coerceIn(MIN_SECONDS, MAX_SECONDS)
    return seconds
  }
}
