"""battery probe (1.67.82, background window 1.67.83): the app's own CPU, wakeups and frames.

Run through verify.sh with VERIFY_PROBE=battery. After the usual setup (pairing) it repeats
VERIFY_BATTERY_REPS (3) rounds of windows of VERIFY_BATTERY_WINDOW (40) seconds each:

  idle      the Developer chat open, seeded with a few long markdown reports, nothing happening;
  stream    the same chat while a PERFLIVE turn streams (Bash steps, then markdown in 40 ms deltas);
  live      the Computer tab's browser live view full screen, on a page that animates all the time
            (served here on 127.0.0.1 and opened by the fake bot in the throwaway server's browser);
  bgstream  (VERIFY_BATTERY_BACKGROUND=1, the default) a PERFLIVE turn streams while the app is in
            the background (HOME pressed in the open chat), measured after VERIFY_BATTERY_BG_SETTLE
            (75) seconds: past the app's 60 s background grace (android-background-suspend).
            The emulator's Android cuts a cached app off (the freezer, and the APP_BACKGROUND
            firewall chain, which also destroys its sockets), so it does no work whatever it does;
            Harout's ColorOS phone did not (14.2 mAh cpu:cached in a day). With
            VERIFY_BATTERY_BG_UNFREEZE=1 (the default) the app runs in the background as there:
            unfrozen (`am unfreeze --sticky`) and on the battery-saver allowlist (`cmd deviceidle
            whitelist`, a phone's "unrestricted" battery setting), which the chain lets through.
            Each bgstream window records `frozen` and `netBlocked`, what the device said at its end.

After each bgstream window the app is brought back while the turn still streams, and the resume
check records resumeMs: from the launcher intent to the first change of the streamed reply on the
screen (live updates flowing again), and whether an offline banner showed on the way (it must not).
VERIFY_BATTERY_FOREGROUND=0 runs only bgstream and the resume check: with VERIFY_BATTERY_BG_SETTLE=20
and VERIFY_BATTERY_WINDOW=20 the app is back about 42 s after HOME, a quick switch inside the grace.

Each window is read twice, at its start and end, with one shell command on the device and no screen
dump in between: the persistent UI dumper is stopped first, because its accessibility connection
makes the app do work it never does on a phone. Per window:

  cpuMsPerS     app process CPU (utime + stime of every thread), ms of CPU per wall second;
  threads       the same per thread name (mqt_v_js is the JS thread, the package name the UI thread);
  ctxPerS       voluntary + involuntary context switches of all threads per second (wakeups);
  framesPerS    frames the app drew per second (`dumpsys gfxinfo` total frames rendered).

Writes <evidence>/battery.json and one `battery:` line per window plus a median summary. Device
animations are on (as on a phone). Lab numbers on an x86_64 emulator, not a phone: compare builds
only within runs taken back to back on the same machine.
"""
import json
import os
import re
import statistics
import sys
import time

from computer_zoom import TestPage

PKG = "com.haroutb5.hbots"
BOT = os.environ.get("VERIFY_BATTERY_BOT", "Developer")
REPS = int(os.environ.get("VERIFY_BATTERY_REPS", "3"))
WINDOW = float(os.environ.get("VERIFY_BATTERY_WINDOW", "40"))
SEED = int(os.environ.get("VERIFY_BATTERY_SEED", "6"))
BACKGROUND = os.environ.get("VERIFY_BATTERY_BACKGROUND", "1") != "0"
BG_SETTLE = float(os.environ.get("VERIFY_BATTERY_BG_SETTLE", "75"))
BG_UNFREEZE = os.environ.get("VERIFY_BATTERY_BG_UNFREEZE", "1") == "1"
# 0 skips the idle, stream and live windows: only bgstream and its resume check (a quick-switch run
# sets VERIFY_BATTERY_BG_SETTLE and VERIFY_BATTERY_WINDOW so the app is back inside the 60 s grace).
FOREGROUND = os.environ.get("VERIFY_BATTERY_FOREGROUND", "1") != "0"
RESUME_TIMEOUT = 30.0
# Dumps in the resume check do not wait for a quiet screen: a streaming chat is never quiet, and a
# dump that waits up to 3 s for it would hide the latency being measured.
RESUME_DUMP_IDLE_MS, RESUME_DUMP_GLOBAL_MS = 50, 250
# The offline banner and the composer's offline line (drive.OFFLINE_TEXT): a resume must show neither.
OFFLINE_TEXT = re.compile(r"Laptop offline.*|Reconnecting to your laptop.*|Messages you send will go out when it reconnects\.|"
                          r"\d+ messages? (?:is|are) waiting to send\..*|Offline\. .*")
HZ = 100.0  # USER_HZ on Android

# A page that changes every frame, so the live view keeps receiving pictures the whole window.
LIVE_PAGE = b"""<!doctype html><html><head><meta name=viewport content="width=device-width,initial-scale=1">
<style>html,body{margin:0;height:100%;background:#111;color:#eee;font:28px sans-serif;overflow:hidden}
#b{position:absolute;top:40%;left:0;width:120px;height:120px;background:#2b8cff;border-radius:12px}
#c{position:absolute;top:10%;left:10%}</style></head><body><div id=c></div><div id=b></div><script>
var b=document.getElementById('b'),c=document.getElementById('c'),t0=performance.now();
function f(t){var x=((t-t0)/8)%(innerWidth-120);b.style.transform='translateX('+x+'px)';c.textContent=new Date().toISOString().slice(11,22);requestAnimationFrame(f);}
requestAnimationFrame(f);fetch('/vp/'+innerWidth+'x'+innerHeight);
</script></body></html>"""

SNAP = (
    "p=$(pidof " + PKG + ") || exit 0; echo PID $p; "
    "for t in /proc/$p/task/*; do echo T ${t##*/}; cat $t/stat; grep ctxt $t/status; done; "
    "dumpsys gfxinfo " + PKG + " | grep -m1 'Total frames rendered'"
)


def parse_snap(text):
    """{pid, threads: {tid: (name, ticks, ctx)}, frames} from one SNAP read."""
    pid, frames, threads = None, None, {}
    tid = None
    for line in text.splitlines():
        line = line.strip()
        if line.startswith("PID "):
            pid = line.split()[1]
        elif line.startswith("T "):
            tid = line.split()[1]
            threads[tid] = ["?", 0, 0]
        elif tid and ")" in line and line.split(" ", 1)[0] == tid:
            head, rest = line.rsplit(")", 1)
            name = head.split("(", 1)[1] if "(" in head else "?"
            f = rest.split()
            # rest starts at field 3 (state): utime is field 14, stime field 15.
            threads[tid][0] = name
            threads[tid][1] = int(f[11]) + int(f[12])
        elif tid and "ctxt_switches" in line:
            m = re.search(r"(\d+)\s*$", line)
            if m:
                threads[tid][2] += int(m.group(1))
        elif "Total frames rendered" in line:
            m = re.search(r"(\d+)", line)
            frames = int(m.group(1)) if m else None
    return {"pid": pid, "threads": threads, "frames": frames}


def window_stats(a, b, secs):
    """CPU, wakeups and frames between two snaps of the same process."""
    if a["pid"] is None or a["pid"] != b["pid"]:
        raise AssertionError(f"app process changed during the window ({a['pid']} -> {b['pid']})")
    by_name, ticks, ctx = {}, 0, 0
    for tid, (name, t1, c1) in b["threads"].items():
        t0, c0 = (a["threads"][tid][1], a["threads"][tid][2]) if tid in a["threads"] else (0, 0)
        dt, dc = max(0, t1 - t0), max(0, c1 - c0)
        ticks += dt
        ctx += dc
        key = re.sub(r"[-#]?\d+$", "", name) or name
        acc = by_name.setdefault(key, [0, 0])
        acc[0] += dt
        acc[1] += dc
    top = sorted(by_name.items(), key=lambda kv: -kv[1][0])[:8]
    frames = None
    if a["frames"] is not None and b["frames"] is not None:
        frames = round((b["frames"] - a["frames"]) / secs, 2)
    return {
        "seconds": round(secs, 1),
        "cpuMsPerS": round(ticks * (1000.0 / HZ) / secs, 1),
        "ctxPerS": round(ctx / secs, 1),
        "framesPerS": frames,
        "threads": {k: {"cpuMsPerS": round(v[0] * (1000.0 / HZ) / secs, 1), "ctxPerS": round(v[1] / secs, 1)} for k, v in top},
    }


class LivePage(TestPage):
    """TestPage, but /live serves the animating page."""

    def __init__(self):
        super().__init__()
        handler = self.httpd.RequestHandlerClass
        page = self
        original = handler.do_GET

        def do_get(h):
            if h.path.startswith("/live"):
                page.log.append((time.time(), h.path))
                h.send_response(200)
                h.send_header("Content-Type", "text/html")
                h.send_header("Cache-Control", "no-store")
                h.send_header("Content-Length", str(len(LIVE_PAGE)))
                h.end_headers()
                h.wfile.write(LIVE_PAGE)
                return
            original(h)

        handler.do_GET = do_get

    def live_url(self):
        return f"http://127.0.0.1:{self.port}/live"


class Battery:
    def __init__(self, r):
        self.r = r
        self.d = r.d
        self.out = {"bot": BOT, "reps": REPS, "window": WINDOW, "seed": SEED, "windows": []}

    def snap(self):
        return parse_snap(self.d.sh(SNAP, timeout=60))

    def quiet(self):
        """No dumper, no keyboard: nothing of the harness keeps the app busy."""
        self.d.stop_dumper()

    def measure(self, kind, rep, settle):
        self.quiet()
        time.sleep(settle)
        a = self.snap()
        t0 = time.monotonic()
        time.sleep(WINDOW)
        b = self.snap()
        stats = window_stats(a, b, time.monotonic() - t0)
        stats.update({"kind": kind, "rep": rep})
        self.out["windows"].append(stats)
        top = ", ".join(f"{k} {v['cpuMsPerS']}" for k, v in list(stats["threads"].items())[:4])
        self.r.note(f"battery: {kind} rep {rep}: cpu {stats['cpuMsPerS']} ms/s, ctx {stats['ctxPerS']}/s, frames {stats['framesPerS']}/s | {top}")
        return stats

    def load(self):
        try:
            out = self.d.sh("cat /proc/loadavg")
            return out.strip()
        except Exception:
            return None

    def run(self):
        r, d = self.r, self.d
        for k in ("window_animation_scale", "transition_animation_scale", "animator_duration_scale"):
            d.sh(f"settings put global {k} 1")
        d.sh("svc power stayon true")
        self.page = LivePage()
        try:
            self._run()
        finally:
            self.page.close()

    def _run(self):
        r, d = self.r, self.d
        r.open_bot(BOT)
        for k in range(1, SEED + 1):
            r.say(BOT, f"PERFDOC{k}")
            time.sleep(0.6)
        mark = self.page.mark()
        r.say(BOT, 'MCPONCE preview_open {"url":"%s"}' % self.page.live_url())
        end = time.time() + 30
        while time.time() < end and not self.page.viewports(mark):
            time.sleep(0.5)
        if not self.page.viewports(mark):
            raise AssertionError("the bot's preview_open did not load the live page")
        time.sleep(3.0)
        host = os.getloadavg()
        self.out["hostLoadBefore"] = [round(x, 2) for x in host]
        for rep in range(1, REPS + 1):
            if not FOREGROUND:
                self.background_stream(rep)
                continue
            # idle: the chat open, nothing arriving.
            r.open_bot(BOT)
            d.key(111)
            self.measure("idle", rep, 8.0)
            # stream: a busy live turn in the open chat.
            r.open_bot(BOT)
            live_secs = int(WINDOW + 24)
            r.say(BOT, f"PERFLIVE{live_secs}")
            started = time.time()
            d.key(111)
            self.measure("stream", rep, 6.0)
            left = live_secs - (time.time() - started) + 6
            if left > 0:
                time.sleep(left)
            # live: the browser live view full screen, the page animating.
            r.reset()
            self.open_live()
            self.measure("live", rep, 5.0)
            self.close_live()
            if BACKGROUND:
                self.background_stream(rep)
        self.out["hostLoadAfter"] = [round(x, 2) for x in os.getloadavg()]
        self.out["summary"] = self.summary()
        with open(f"{r.ev}/battery.json", "w") as f:
            json.dump(self.out, f, indent=1)
        r.note("battery: summary " + json.dumps(self.out["summary"]))

    def background_stream(self, rep):
        """bgstream: a live turn streams while the app is in the background, then the resume check."""
        r, d = self.r, self.d
        r.reset()
        r.open_bot(BOT)
        live_secs = int(BG_SETTLE + WINDOW + RESUME_TIMEOUT + 20)
        r.say(BOT, f"PERFLIVE{live_secs}")
        started = time.time()
        d.key(111)
        uid = re.search(r"uid:(\d+)", d.sh(f"cmd package list packages -U {PKG}"))
        uid = uid.group(1) if uid else None
        if BG_UNFREEZE:
            d.sh(f"cmd deviceidle whitelist +{PKG}")
        time.sleep(4.0)
        d.key(3)  # HOME: the app leaves the screen with the turn streaming into it
        if BG_UNFREEZE:
            d.sh(f"am unfreeze --sticky {PKG}")
        stats = self.measure("bgstream", rep, BG_SETTLE)
        stats["unfreeze"] = BG_UNFREEZE
        stats["frozen"] = d.sh(f"am isfrozen {PKG}").strip()
        blocked = re.search(rf"UID={uid} .*?effective=(\S+?)}}", d.sh("dumpsys netpolicy | grep 'blocked_state'")) if uid else None
        stats["netBlocked"] = blocked.group(1) if blocked else None
        r.note(f"battery: bgstream rep {rep}: unfreeze {BG_UNFREEZE}, at the end frozen {stats['frozen']}, network blocked {stats['netBlocked']}")
        self.resume(rep)
        if BG_UNFREEZE:
            d.sh(f"cmd deviceidle whitelist -{PKG}")
        left = live_secs - (time.time() - started) + 6
        if left > 0:
            time.sleep(left)

    def resume(self, rep):
        """Bring the app back while the turn streams; time until the reply on screen moves again."""
        r, d = self.r, self.d
        ui = sys.modules[type(d).__module__]
        saved = ui.DUMP_IDLE_MS, ui.DUMP_GLOBAL_MS
        ui.DUMP_IDLE_MS, ui.DUMP_GLOBAL_MS = RESUME_DUMP_IDLE_MS, RESUME_DUMP_GLOBAL_MS
        d.stop_dumper()
        d.start_dumper(d.dumper_cache)
        try:
            self._resume(rep)
        finally:
            d.stop_dumper()
            ui.DUMP_IDLE_MS, ui.DUMP_GLOBAL_MS = saved
            d.start_dumper(d.dumper_cache)

    def _resume(self, rep):
        r, d = self.r, self.d

        def content(s):
            return tuple(t for t in s.texts() if len(t) > 30 and not OFFLINE_TEXT.fullmatch(t))

        t0 = time.monotonic()
        d.sh(f"monkey -p {PKG} -c android.intent.category.LAUNCHER 1")
        first_at, first, moved_at, banner, dumps = None, None, None, False, 0
        while time.monotonic() - t0 < RESUME_TIMEOUT:
            s = d.dump()
            dumps += 1
            now = time.monotonic()
            if any(OFFLINE_TEXT.fullmatch(t) for t in s.texts()):
                banner = True
            seen = content(s)
            if not seen:
                continue
            if first is None:
                first_at, first = now, seen
                continue
            if seen != first:
                moved_at = now
                break
        out = {
            "kind": "resume",
            "rep": rep,
            "firstDrawMs": None if first_at is None else round((first_at - t0) * 1000),
            "resumeMs": None if moved_at is None else round((moved_at - t0) * 1000),
            "offlineBanner": banner,
            "dumps": dumps,
        }
        self.out.setdefault("resumes", []).append(out)
        r.note(f"battery: resume rep {rep}: first draw {out['firstDrawMs']} ms, reply moving again {out['resumeMs']} ms ({dumps} dumps), offline banner {banner}")
        # Recorded, not fatal: the build before the change is measured with the same probe.
        if banner or moved_at is None:
            r.note(f"battery: resume rep {rep}: NOT CLEAN (offline banner {banner}, reply moved {moved_at is not None})")

    def open_live(self):
        r, d = self.r, self.d
        r.tab("Computer")
        s, seg = d.wait(lambda s: next((x for x in s.find(text="Browser")), None), 15)
        if not seg:
            raise AssertionError("Computer tab: no Browser source")
        d.tap(seg)
        time.sleep(1.0)
        s, stage = d.wait(lambda s: next((x for x in s.find(desc="Open browser full screen")
                                         if x.clickable and x.box[3] - x.box[1] > 400), None), 20)
        if not stage:
            raise AssertionError("no inline browser picture to open full screen")
        d.tap(stage)
        s, ex = d.wait(lambda s: s.first(desc="Exit full screen"), 15)
        if not ex:
            raise AssertionError("full screen live view did not open")
        try:
            d.shot(f"{r.ev}/shots/battery-live.png")
        except Exception:
            pass

    def close_live(self):
        s = self.d.dump()
        n = next((x for x in s.find(desc="Exit full screen") if x.clickable), None)
        if n:
            self.d.tap(n)
            time.sleep(1.0)

    def summary(self):
        out = {}
        resumes = self.out.get("resumes", [])
        if resumes:
            moved = [x["resumeMs"] for x in resumes if x["resumeMs"] is not None]
            drawn = [x["firstDrawMs"] for x in resumes if x["firstDrawMs"] is not None]
            out["resume"] = {
                "resumeMs": round(statistics.median(moved)) if moved else None,
                "resumeMsAll": [x["resumeMs"] for x in resumes],
                "firstDrawMs": round(statistics.median(drawn)) if drawn else None,
                "offlineBanners": sum(1 for x in resumes if x["offlineBanner"]),
                "notMoved": sum(1 for x in resumes if x["resumeMs"] is None),
            }
        for kind in ("idle", "stream", "live", "bgstream"):
            ws = [w for w in self.out["windows"] if w["kind"] == kind]
            if not ws:
                continue
            med = lambda key: round(statistics.median([w[key] for w in ws if w[key] is not None]), 1) if any(w[key] is not None for w in ws) else None
            names = {}
            for w in ws:
                for k, v in w["threads"].items():
                    names.setdefault(k, []).append(v["cpuMsPerS"])
            top = sorted(((k, round(statistics.median(v + [0.0] * (len(ws) - len(v))), 1)) for k, v in names.items()), key=lambda kv: -kv[1])[:5]
            out[kind] = {
                "cpuMsPerS": med("cpuMsPerS"),
                "cpuMsPerSAll": [w["cpuMsPerS"] for w in ws],
                "ctxPerS": med("ctxPerS"),
                "framesPerS": med("framesPerS"),
                "topThreads": dict(top),
            }
        return out
