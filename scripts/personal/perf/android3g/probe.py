#!/usr/bin/env python3
"""hbots perf: the Android journeys on a slow link. Started by run.sh, never on its own.

  python3 -I -B probe.py --scripts <verify skill scripts> --apk A --adb "adb -P .. -s .." --evidence EV
                         --srv SRV --link-host URL --tunnel-log LOG --control PORT [--runs 3] [--seed 40]

It reuses the verify driver (drive.py's Run: install, clear, pair, open a chat, type) and adds
nothing to it. Setup and seeding run at full speed; every measured journey runs with the link
proxy (link.mjs) shaping. Each journey's end is something the user waits for, read from the
screen; network numbers (bytes, requests, the time the socket was up) come from the proxy.
Screen times are read with uiautomator dumps, so they carry about half a dump (0.2-0.4 s) of
error. Writes <EV>/android3g.json: every run, and per journey the median and spread."""
import argparse
import json
import os
import re
import statistics
import sys
import time
import urllib.request

LIMIT = 60.0  # no wait in a journey runs longer: a journey that has not ended by then is a FAIL with "timeout"
QUIET_MS = 2000  # the link counts as settled after this long with no answer bytes (small keep-alives ignored)
QUIET_SMALL = 400  # deliveries of at most this many bytes do not count as traffic
OPENER = urllib.request.build_opener(urllib.request.ProxyHandler({}))


def main():
    p = argparse.ArgumentParser()
    for name in ("scripts", "apk", "adb", "evidence", "srv", "link-host", "tunnel-log", "control"):
        p.add_argument(f"--{name}", required=True)
    p.add_argument("--tunnel-unit", default="")
    p.add_argument("--runs", type=int, default=3)
    p.add_argument("--seed", type=int, default=40)
    # Phone-side shaping (phone3g.py): the AVD's http_proxy points at it for every measured journey, and
    # link.mjs only records (and stalls). Without these, link.mjs shapes the origin side as before.
    p.add_argument("--phone-proxy", type=int, default=0)
    p.add_argument("--phone-control", type=int, default=0)
    a = p.parse_args()
    sys.path.insert(0, a.scripts)
    import drive  # noqa: E402  (the verify skill's driver, read-only)

    drive.time.sleep = drive.counted_sleep
    args = argparse.Namespace(apk=a.apk, adb=a.adb, evidence=a.evidence, srv=a.srv, link_host=a.link_host,
                              only="", probe="android3g", tunnel_unit=a.tunnel_unit, tunnel_log=a.tunnel_log)
    run = drive.Run(args)
    probe = Probe(run, drive, int(a.control), a.evidence, a.phone_proxy, a.phone_control)
    try:
        return probe.main(a.runs, a.seed)
    finally:
        run.d.stop_dumper()


class Probe:
    def __init__(self, run, drive, control, ev, phone_proxy=0, phone_control=0):
        self.r, self.drive, self.d, self.control, self.ev = run, drive, run.d, control, ev
        self.phone_proxy, self.phone_control = phone_proxy, phone_control
        self.runs = []
        self.notes = []

    # ---- the proxy ----
    def ctl(self, path, method="GET"):
        req = urllib.request.Request(f"http://127.0.0.1:{self.control}{path}", method=method, data=b"" if method == "POST" else None)
        with OPENER.open(req, timeout=10) as res:
            return json.load(res)

    def shape(self, on):
        if not self.phone_proxy:
            self.ctl(f"/shape?on={1 if on else 0}", "POST")
            return
        # 10.0.2.2 is the laptop from inside the emulator. Connections already open stay direct, so every
        # measured journey starts from a stopped app (cold) or one started after this (the rest).
        self.d.sh(f"settings put global http_proxy {f'10.0.2.2:{self.phone_proxy}' if on else ':0'}")
        got = self.d.sh("settings get global http_proxy")
        self.note(f"phone http_proxy {'on' if on else 'off'}: {str(got).strip()[:40]}")

    def phone(self):
        """The phone link's totals and connections, or None without phone3g."""
        if not self.phone_control:
            return None
        req = urllib.request.Request(f"http://127.0.0.1:{self.phone_control}/conns")
        with OPENER.open(req, timeout=10) as res:
            return json.load(res)

    def phone_delta(self, mark):
        """What crossed the phone's own link since `mark`: wire bytes (TLS included) and the connections it opened."""
        if mark is None:
            return {}
        now = self.phone()
        new = [c for c in now["conns"] if c["openAt"] >= mark["t"]]
        return {"wire_down_kb": round((now["down"] - mark["down"]) / 1024, 1),
                "wire_up_kb": round((now["up"] - mark["up"]) / 1024, 1),
                "new_conns": len(new),
                "conns": [{"id": c["id"], "at": round(c["openAt"] - mark["t"]), "ready": c["readyAt"] and round(c["readyAt"] - c["openAt"]),
                           "open_s": round(((c["closeAt"] or now["t"]) - c["openAt"]) / 1000, 1), "closed": c["closeAt"] is not None,
                           "up": c["up"], "down": c["down"]} for c in new]}

    def clock(self):
        """(probe seconds, proxy ms) at the same moment."""
        a = time.monotonic()
        t = self.ctl("/now")["t"]
        b = time.monotonic()
        return (a + b) / 2, t

    def since(self, proxy_ms):
        """Requests that reached the proxy at or after `proxy_ms`, and the proxy's totals."""
        st = self.ctl("/stats")
        return [q for q in st["requests"] if q["at"] >= proxy_ms], st

    def bytes_since(self, mark):
        st = self.ctl("/stats")
        return st["down"] - mark["down"], st["up"] - mark["up"]

    # ---- the screen ----
    def until(self, t0, pred, limit=LIMIT):
        """Seconds from t0 to the dump whose screen satisfies pred (timed at the middle of that dump), the screen and pred's value;
        (None, last screen, None) after `limit`."""
        s = None
        while True:
            a = time.monotonic()
            s = self.d.dump()
            b = time.monotonic()
            v = pred(s)
            if v:
                return round((a + b) / 2 - t0, 2), s, v
            if b - t0 > limit:
                return None, s, None
            time.sleep(0.05)

    def banner(self, s):
        return self.r.offline_banner(s)

    def launch(self):
        self.d.sh(f"monkey -p {self.drive.PKG} -c android.intent.category.LAUNCHER 1")

    def row(self, s, bot="Developer"):
        return self.r.bot_row(s, bot)

    def shot(self, name):
        try:
            self.r.shot(f"3g-{name}")
        except Exception as e:  # a screenshot is evidence, never a verdict
            self.note(f"screenshot {name} failed: {type(e).__name__}")

    def note(self, msg):
        self.notes.append(msg)
        self.r.note(f"3g: {msg}")

    # ---- the link after a journey's mark ----
    def settle(self, t0p, limit_s=LIMIT):
        """Proxy ms from t0p to the last answer slice of more than QUIET_SMALL bytes (on any connection, the socket included)
        once the link has been quiet for QUIET_MS, or None."""
        end = time.monotonic() + limit_s
        while time.monotonic() < end:
            got = self.ctl(f"/deliveries?since={t0p}")
            now = self.ctl("/now")["t"]
            last = max((t for t, size, _ in got if size > QUIET_SMALL), default=t0p)
            if now - last >= QUIET_MS:
                return last - t0p
            time.sleep(0.4)
        return None

    def window(self, res, t0p):
        """The journey's span on the proxy's clock, for breakdown.mjs."""
        res["win"] = [t0p, self.ctl("/now")["t"]]
        return res

    def socket_up(self, reqs):
        """Proxy ms (absolute) when the newest WebSocket's 101 reached the phone, or None."""
        ups = [q["at"] + q["firstByteMs"] for q in reqs if q["ws"] and q["status"] == 101 and q["firstByteMs"] is not None]
        return max(ups) if ups else None

    def paths(self, reqs):
        out = {}
        for q in reqs:
            key = re.sub(r"[0-9a-f]{8}-[0-9a-f-]{27,}", ":id", q["path"].split("?")[0])
            o = out.setdefault(key, {"n": 0, "down": 0, "up": 0, "worstMs": 0})
            o["n"] += 1
            o["down"] += q["downBytes"]
            o["up"] += q["upBytes"]
            if not q["ws"] and q["doneMs"] is not None:
                o["worstMs"] = max(o["worstMs"], q["doneMs"])
        return out

    # ---- journeys ----
    def app_open(self, kind, n):
        """kind cold: the app's process is stopped first; warm: it went to the background 10 s ago. Ends when the Developer row shows
        (usable), then when the live socket is up with no offline line (live), then when the link goes quiet (synced)."""
        if kind == "cold":
            self.d.sh(f"am force-stop {self.drive.PKG}")
            time.sleep(1.5)
        else:
            self.d.key(3)
            time.sleep(10)
        mark = self.ctl("/stats")
        t0, t0p = self.clock()
        self.launch()
        usable, s, _ = self.until(t0, lambda s: self.row(s))
        res = {"usable_s": usable}
        if n == 0:
            self.shot(f"{kind}-usable")

        def live(s):
            reqs, _ = self.since(t0p - 50)
            up = self.socket_up(reqs)
            return (up or (kind == "warm" and not any(q["ws"] for q in reqs))) and self.row(s) and not self.banner(s)

        live_s, s, _ = self.until(t0, live)
        reqs, _ = self.since(t0p - 50)
        up = self.socket_up(reqs)
        res["live_s"] = live_s
        res["socket_s"] = round((up - t0p) / 1000, 2) if up else None
        settled = self.settle(t0p)
        res["synced_s"] = round(settled / 1000, 2) if settled is not None else None
        reqs, _ = self.since(t0p - 50)
        down, upb = self.bytes_since(mark)
        res.update(down_kb=round(down / 1024, 1), up_kb=round(upb / 1024, 1), requests=len(reqs), paths=self.paths(reqs))
        compat = [q for q in reqs if q["path"].startswith("/api/personal/client-compat")]
        if compat and compat[0]["doneMs"] is not None:
            res["update_check_s"] = round((compat[0]["at"] + compat[0]["doneMs"] - t0p) / 1000, 2)
            res["update_check_kb"] = round(compat[0]["downBytes"] / 1024, 2)
        if usable is None or live_s is None:
            res["fail"] = f"timeout: usable={usable} live={live_s} banner={self.banner(s)!r}"
            self.shot(f"{kind}-fail-{n}")
        return self.window(res, t0p)

    def open_chat(self, n):
        """From a freshly started app that has synced, tap the long chat: ends when its last message and the composer show."""
        self.d.sh(f"am force-stop {self.drive.PKG}")
        time.sleep(1.5)
        t0, t0p = self.clock()
        self.launch()
        _, s, row = self.until(t0, lambda s: self.row(s))
        self.until(t0, lambda s: self.socket_up(self.since(t0p - 50)[0]) and not self.banner(s))
        self.settle(t0p)
        s, row = self.d.wait(lambda s: self.row(s), 10)
        if not row:
            return {"fail": "no Developer row"}
        mark = self.ctl("/stats")
        t0, t0p = self.clock()
        self.d.tap(row)
        shown, s, _ = self.until(t0, lambda s: s.first(text=r".*LASTMARK ZZ.*") and self.r.composer_field(s))
        settled = self.settle(t0p)
        reqs, _ = self.since(t0p - 50)
        down, upb = self.bytes_since(mark)
        if n == 0:
            self.shot("chat-open")
        res = {"shown_s": shown, "synced_s": round(settled / 1000, 2) if settled is not None else None,
               "down_kb": round(down / 1024, 1), "up_kb": round(upb / 1024, 1), "requests": len(reqs), "paths": self.paths(reqs)}
        if shown is None:
            res["fail"] = f"timeout: last message not shown, banner={self.banner(s)!r}"
            self.shot(f"chat-open-fail-{n}")
        else:
            self.r.learn(s)
        return self.window(res, t0p)

    def live_line(self, s, words):
        """The chat header's status line ("<state> · <live line>", replies in one go, 1.67.73) holding the words. Only the
        header at the top of the screen: an older turn's text still in the chat must not count (runs 2+ matched it in 0.11 s)."""
        return next((x for x in s.nodes if s.drawn(x) and " · " in x.text and words in x.text and x.box[3] <= s.height * 0.2), None)

    def send(self, n):
        """In the open chat, send SLOW4 m<n>: ends when the bot's first words ("Working on the slow job.") show, as a bubble
        under it (streamed replies, and every APK before 1.67.73) or as the header's live line (replies in one go, the
        1.67.73 default, where the bubble waits for the turn to end)."""
        text = f"SLOW4 m{n}{int(time.time()) % 1000}"
        self.d.tap_xy(*self.r.h["field"])
        time.sleep(0.3)
        self.d.type(text)
        self.d.key(111)
        time.sleep(0.5)
        mark = self.ctl("/stats")
        t0, t0p = self.clock()
        self.d.tap_xy(*self.r.h["send"])

        def mine(s):
            return next((x for x in s.nodes if x.text == text and s.drawn(x)), None)

        def bubble(s):
            me = mine(s)
            return me and next((x for x in s.nodes if x.text == "Working on the slow job." and s.drawn(x) and x.box[1] >= me.box[3] - 4), None)

        where = {}

        def first_words(s):
            hit = bubble(s)
            if hit is None and (line := self.live_line(s, "Working on the slow job.")) is not None:
                where.setdefault("at", "live line")
                return line
            if hit is not None:
                where.setdefault("at", "bubble")
                where.setdefault("node", hit.rid or hit.desc[:40])
            return hit

        echo, s, _ = self.until(t0, mine, 20)
        first, s, _ = self.until(t0, first_words)
        done, s, _ = self.until(t0, lambda s: (me := mine(s)) and next((x for x in s.nodes if x.text == "Slow job finished." and s.drawn(x) and x.box[1] >= me.box[3] - 4), None))
        down, upb = self.bytes_since(mark)
        reqs, _ = self.since(t0p - 50)
        if n == 0:
            self.shot("send-done")
        res = {"echo_s": echo, "first_words_s": first, "first_words_at": where.get("at"), "first_words_node": where.get("node"), "finished_s": done,
               "down_kb": round(down / 1024, 1), "up_kb": round(upb / 1024, 1), "requests": len(reqs), "paths": self.paths(reqs)}
        if first is None or done is None:
            res["fail"] = f"timeout: first={first} finished={done} banner={self.banner(s)!r}"
            self.shot(f"send-fail-{n}")
        return self.window(res, t0p)

    def long_reply(self, n):
        """In Researcher's chat, send LONGREPLY8 l<n>: one line, a Bash step, then a ~6 KB answer streamed over 8 s. Ends when
        the answer's last line ("End of the long reply.") shows. down_kb is what a long reply costs the phone on 3G.
        Not in the long Developer chat: the next run's chat_open waits for LASTMARK ZZ there, which a long reply scrolls away."""
        self.r.leave_chat()
        self.r.open_bot("Researcher")
        tag = f"l{n}{int(time.time()) % 1000}"
        text = f"LONGREPLY8 {tag}"
        self.d.tap_xy(*self.r.h["field"])
        time.sleep(0.3)
        self.d.type(text)
        self.d.key(111)
        time.sleep(0.5)
        mark = self.ctl("/stats")
        t0, t0p = self.clock()
        self.d.tap_xy(*self.r.h["send"])

        def mine(s):
            return next((x for x in s.nodes if x.text == text and s.drawn(x)), None)

        def answer_end(s):
            # This run's answer, not an earlier one still on screen.
            return next((x for x in s.nodes if f"End of the long reply. [{tag}]" in x.text and s.drawn(x)), None)

        echo, s, _ = self.until(t0, mine, 20)
        done, s, _ = self.until(t0, answer_end)
        settled = self.settle(t0p)
        down, upb = self.bytes_since(mark)
        reqs, _ = self.since(t0p - 50)
        if n == 0:
            self.shot("long-reply-done")
        res = {"echo_s": echo, "done_s": done, "synced_s": round(settled / 1000, 2) if settled is not None else None,
               "down_kb": round(down / 1024, 1), "up_kb": round(upb / 1024, 1), "requests": len(reqs), "paths": self.paths(reqs)}
        if done is None:
            res["fail"] = f"timeout: answer not shown, banner={self.banner(s)!r}"
            self.shot(f"long-reply-fail-{n}")
        return self.window(res, t0p)

    def computer(self, n):
        """The Computer tab: Live | Stats shown, then Stats until its status chip says Live (a fresh sample on screen)."""
        self.r.leave_chat()
        self.r.to_chats()
        t0, _ = self.clock()
        self.r.tab("Computer")
        tabs, s, _ = self.until(t0, lambda s: s.first(text="Live") and s.first(text="Stats"))
        res = {"tabs_s": tabs}
        if tabs is None:
            res["fail"] = "timeout: no Live | Stats"
            return res
        time.sleep(3)
        if n == 0:
            self.shot("computer-live")
        stats = next((x for x in s.find(text="Stats") if x.clickable), None) or s.first(text="Stats")
        mark = self.ctl("/stats")
        t0, t0p = self.clock()
        self.d.tap(stats)
        live, s, _ = self.until(t0, lambda s: s.first(desc="Status: Live"))
        time.sleep(1)
        reqs, _ = self.since(t0p - 50)
        feed = [q for q in reqs if q["path"].startswith("/api/personal/performance/stream")]
        down, upb = self.bytes_since(mark)
        if n == 0:
            self.shot("computer-stats")
        res.update(stats_live_s=live, down_kb=round(down / 1024, 1), requests=len(reqs), paths=self.paths(reqs))
        if feed and live is not None:
            # the stream's bytes delivered by the time Live showed: what the hello cost on this link
            at = feed[0]["at"]
            cut = t0p + live * 1000 - at
            got = [b for ms, b in feed[0]["timeline"] if ms <= cut]
            res["stream_kb_at_live"] = round((got[-1] if got else 0) / 1024, 1)
            res["stream_path"] = feed[0]["path"]
        if live is None:
            res["fail"] = f"timeout: Stats never Live, chip={next((x.desc for x in s.nodes if x.desc.startswith('Status: ')), None)!r}"
            self.shot(f"stats-fail-{n}")
        return self.window(res, t0p)

    def tasks(self, n):
        t0, t0p = self.clock()
        self.r.tab("Tasks")
        shown, s, _ = self.until(t0, lambda s: s.first(text="No bot is working right now.") or s.first(text="Running now")
                                 or next((x for x in s.nodes if x.rid.startswith("work-open-chat-") and s.drawn(x)), None))
        reqs, _ = self.since(t0p - 50)
        if n == 0:
            self.shot("tasks")
        res = {"shown_s": shown, "requests": len(reqs), "paths": self.paths(reqs)}
        if shown is None:
            res["fail"] = "timeout: Tasks never showed its list"
        self.r.tab("Chats")
        return res

    def stall(self, n):
        """The link goes silent with the app on Chats: how long until the app says so, and how long after the link is back
        until it is live again. A message sent while silent must go out after."""
        self.r.to_chats()
        time.sleep(2)
        t0, t0p = self.clock()
        self.ctl("/stall?on=1", "POST")
        noticed, s, shown = self.until(t0, lambda s: self.banner(s), 90)
        if n == 0:
            self.shot("stall-noticed")
        t1, t1p = self.clock()
        self.ctl("/stall?on=0", "POST")
        back, s, _ = self.until(t1, lambda s: not self.banner(s) and self.row(s) and self.socket_up(self.since(t1p)[0]), 90)
        res = {"noticed_s": noticed, "banner": shown, "back_s": back}
        if noticed is None or back is None:
            res["fail"] = f"timeout: noticed={noticed} back={back}"
            self.shot(f"stall-fail-{n}")
        return res

    # ---- the whole run ----
    def seed(self, count):
        """A long Developer chat at full speed: LONGMSG turns (about 1 KB of reply each) with a wide table and a wide code
        block in between, then the last message the chat-open journey waits for."""
        self.r.open_bot("Developer")
        for i in range(count):
            word = "TABLEMSG" if i % 10 == 4 else "WIDECODE" if i % 10 == 8 else "LONGMSG"
            self.r.say("Developer", f"{word} s{i}")
        self.r.say("Developer", "LASTMARK ZZ")  # capitals: the keyboard capitalises a lower-case first word
        self.d.wait(lambda s: s.first(text="Got it."), 15)
        self.r.leave_chat()

    def main(self, runs, seed_count):
        r = self.r
        t = time.time()
        try:
            r.setup()
            self.seed(seed_count)
        except Exception as e:
            r.note(f"3g SETUP FAILED: {type(e).__name__}: {e}")
            r.save_diag("3g-setup-fail")
            json.dump({"setup_fail": f"{type(e).__name__}: {e}"[:300]}, open(f"{self.ev}/android3g.json", "w"), indent=1)
            return 2
        self.note(f"set up and seeded in {time.time() - t:.0f} s, app {r.version}")
        self.shape(True)
        for n in range(runs):
            one = {}
            for name, fn in (("cold", lambda: self.app_open("cold", n)), ("warm", lambda: self.app_open("warm", n)),
                             ("chat_open", lambda: self.open_chat(n)), ("send", lambda: self.send(n)),
                             ("long_reply", lambda: self.long_reply(n)),
                             ("computer", lambda: self.computer(n)), ("tasks", lambda: self.tasks(n)),
                             ("stall", lambda: self.stall(n))):
                try:
                    pmark = self.phone()
                    one[name] = fn()
                    one[name].update(self.phone_delta(pmark))
                except Exception as e:
                    one[name] = {"fail": f"{type(e).__name__}: {str(e)[:200]}"}
                    r.save_diag(f"3g-{name}-{n}")
                    try:
                        r.reset()
                    except Exception:
                        pass
                self.note(f"run {n + 1} {name}: " + json.dumps({k: v for k, v in one[name].items() if k not in ("paths", "conns")}))
            self.runs.append(one)
        self.shape(False)
        out = {"version": r.version, "runs": self.runs, "median": summarize(self.runs), "notes": self.notes,
               "link": ({"side": "phone", "down_kbps": 384, "up_kbps": 384, "rtt_ms": 400} if self.phone_proxy
                        else {"side": "origin", "down_kbps": 400, "up_kbps": 400, "rtt_ms": 400}), "seconds": round(time.time() - t)}
        json.dump(out, open(f"{self.ev}/android3g.json", "w"), indent=1)
        fails = [(i, k, v["fail"]) for i, one in enumerate(self.runs) for k, v in one.items() if "fail" in v]
        r.note(f"3g DONE {len(self.runs)} runs, {len(fails)} journey failures, {time.time() - t:.0f} s")
        return 1 if fails else 0


def summarize(runs):
    """Per journey and number: median, min, max over the runs that have it."""
    out = {}
    for one in runs:
        for journey, res in one.items():
            for key, value in res.items():
                if isinstance(value, (int, float)) and not isinstance(value, bool):
                    out.setdefault(journey, {}).setdefault(key, []).append(value)
    return {j: {k: {"p50": round(statistics.median(v), 2), "min": min(v), "max": max(v), "n": len(v)} for k, v in keys.items()}
            for j, keys in out.items()}


if __name__ == "__main__":
    sys.exit(main())
