#!/usr/bin/env python3
"""hbots perf: the phone's own 3G link, for android3g/run.sh (QA only, never shipped).

  python3 -I phone3g.py --listen 34674 --control 34675 [--rate 384000] [--delay 200] --log LOG

The emulator's `network speed umts` does not slow this AVD, so the app's traffic goes through
this HTTP proxy instead: probe.py points the AVD's global http_proxy at 10.0.2.2:LISTEN. Every
connection shares one up link and one down link of RATE bits/s each, and every byte arrives
DELAY ms after it left the link (the model of the 1.67.70 slow3g-proxy.py: 384 kbit/s each way,
400 ms round trip). A CONNECT pays one more round trip before it is answered, as a TCP handshake
does on a radio link; the TLS handshake inside it then crosses the slow link like any bytes.
CONNECT goes to port 443 only.

Control (127.0.0.1 only), times in ms on this proxy's monotonic clock:
  GET /now    {t}
  GET /conns  {t, up, down, conns: [{id, host, openAt, readyAt, closeAt, up, down, firstDownAt, lastDownAt}]}
              up/down are the bytes the phone sent and received through the link so far.
"""
import argparse
import asyncio
import itertools
import json
import time

p = argparse.ArgumentParser()
p.add_argument("--listen", type=int, required=True)
p.add_argument("--control", type=int, required=True)
p.add_argument("--rate", type=int, default=384000)
p.add_argument("--delay", type=float, default=200.0)
p.add_argument("--log", required=True)
a = p.parse_args()
if 38472 in (a.listen, a.control):
    raise SystemExit("phone3g: 38472 is the live server")
RATE = a.rate / 8.0  # bytes per second
DELAY = a.delay / 1000.0
T0 = time.monotonic()


def now_ms():
    return round((time.monotonic() - T0) * 1000, 1)


def log(msg):
    with open(a.log, "a") as f:
        f.write(f"{time.strftime('%H:%M:%S')} {msg}\n")


class Link:
    """One direction of the radio link: bytes leave one after another at RATE, then take DELAY to arrive."""

    def __init__(self):
        self.free_at = 0.0

    def arrival(self, n):
        start = max(time.monotonic(), self.free_at)
        self.free_at = start + n / RATE
        return self.free_at + DELAY


UP, DOWN = Link(), Link()
CONNS = []
# A refused request never joins CONNS, so ids come from a counter, not len(CONNS).
NEXT_ID = itertools.count(1)
TOTAL = {"up": 0, "down": 0}


async def pipe(reader, writer, link, conn, key):
    queue = asyncio.Queue()

    async def feed():
        try:
            while True:
                chunk = await reader.read(4096)
                if not chunk:
                    break
                queue.put_nowait((link.arrival(len(chunk)), chunk))
        except (ConnectionError, OSError):
            pass
        queue.put_nowait(None)

    async def drain():
        try:
            while True:
                item = await queue.get()
                if item is None:
                    break
                at, chunk = item
                wait = at - time.monotonic()
                if wait > 0:
                    await asyncio.sleep(wait)
                writer.write(chunk)
                await writer.drain()
                # Counted when the bytes have crossed the link, so a journey's bytes end with its wait.
                conn[key] += len(chunk)
                TOTAL[key] += len(chunk)
                if key == "down":
                    conn["firstDownAt"] = conn["firstDownAt"] or now_ms()
                    conn["lastDownAt"] = now_ms()
            if writer.can_write_eof():
                writer.write_eof()
        except (ConnectionError, OSError):
            pass

    await asyncio.gather(feed(), drain())


async def handle(creader, cwriter):
    conn = {"id": next(NEXT_ID), "host": "", "openAt": now_ms(), "readyAt": None, "closeAt": None,
            "up": 0, "down": 0, "firstDownAt": None, "lastDownAt": None}
    try:
        head = await asyncio.wait_for(creader.readuntil(b"\r\n\r\n"), 30)
        method, target, _version = head.partition(b"\r\n")[0].decode("latin-1").split()
        host, _, port = target.rpartition(":")
        if method != "CONNECT" or port != "443":
            raise PermissionError(f"{method} {target}")
        conn["host"] = host
        CONNS.append(conn)
        await asyncio.sleep(2 * DELAY)
        ureader, uwriter = await asyncio.open_connection(host, 443)
        cwriter.write(b"HTTP/1.1 200 Connection established\r\n\r\n")
        await cwriter.drain()
        conn["readyAt"] = now_ms()
    except Exception as e:
        log(f"refused: {type(e).__name__} {str(e)[:80]}")
        try:
            cwriter.write(b"HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n")
            await cwriter.drain()
        except Exception:
            pass
        cwriter.close()
        return
    log(f"open #{conn['id']} {host}")
    await asyncio.gather(pipe(creader, uwriter, UP, conn, "up"), pipe(ureader, cwriter, DOWN, conn, "down"))
    for w in (uwriter, cwriter):
        try:
            w.close()
        except Exception:
            pass
    conn["closeAt"] = now_ms()
    log(f"close #{conn['id']} {host} up={conn['up']} down={conn['down']} secs={(conn['closeAt'] - conn['openAt']) / 1000:.1f}")


async def control(reader, writer):
    try:
        line = (await asyncio.wait_for(reader.readuntil(b"\r\n\r\n"), 5)).partition(b"\r\n")[0].decode("latin-1")
        path = line.split()[1] if len(line.split()) == 3 else ""
        if path == "/now":
            body = {"t": now_ms()}
        elif path == "/conns":
            body = {"t": now_ms(), **TOTAL, "conns": CONNS}
        else:
            body = {"error": "unknown path"}
        data = json.dumps(body).encode()
        writer.write(b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nConnection: close\r\n"
                     + f"Content-Length: {len(data)}\r\n\r\n".encode() + data)
        await writer.drain()
    except Exception:
        pass
    writer.close()


async def main():
    proxy = await asyncio.start_server(handle, "127.0.0.1", a.listen)
    ctl = await asyncio.start_server(control, "127.0.0.1", a.control)
    log(f"listening 127.0.0.1:{a.listen} rate={a.rate} bit/s each way, one-way delay {a.delay:.0f} ms, control {a.control}")
    async with proxy, ctl:
        await asyncio.gather(proxy.serve_forever(), ctl.serve_forever())


asyncio.run(main())
