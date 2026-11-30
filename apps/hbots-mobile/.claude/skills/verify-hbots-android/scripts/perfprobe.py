"""chat-perf probe (1.67.75): frame stats for opening, scrolling and leaving a long, busy chat.

Run through verify.sh with VERIFY_PROBE=chat-perf. After the usual setup (pairing) it:
  1. turns the device's animations back on (verify.sh boots with them off);
  2. seeds the Developer chat with PERFDOC replies (long markdown with tables and code);
  3. starts a PERFLIVE turn (Bash steps with long descriptions, then a long report streamed in
     40 ms deltas), so the header flips between "Running: …" and "Writing reply…" throughout;
  4. watches the open chat with screen dumps during the steps phase and records how far the
     chip strip, the list and the newest message move when only the header or work row changed;
  5. leaves, then runs CYCLES cycles of: open the chat from the Chats tab, fling the list up and
     down, press back. Each interaction is captured with `dumpsys gfxinfo <pkg> framestats`.

Writes <evidence>/chat-perf.json and prints one summary line per interaction. Times: frame
times are FrameCompleted - IntendedVsync (CLOCK_MONOTONIC). A mark is `log -t HBPERF` on the
device right before and after the `input` command, so an input's own start-up time is bounded:
latency is reported as [after-mark, before-mark] bounds. When the app logs `HBotsBack` (1.67.75
native back), the delivery time is exact and `deliveredToFrameMs` is reported too.
"""
import json
import os
import re
import statistics
import time

PKG = "com.haroutb5.hbots"
BOT = os.environ.get("VERIFY_PERF_BOT", "Developer")
SEED = int(os.environ.get("VERIFY_PERF_SEED", "24"))
CYCLES = int(os.environ.get("VERIFY_PERF_CYCLES", "5"))
LIVE_SECONDS = int(os.environ.get("VERIFY_PERF_LIVE", "150"))
# VERIFY_PERF_TRACE=1: an atrace (gfx view input, app sections) around each scroll, saved as
# scroll-<n>.trace in the evidence folder. It costs frames itself, so its numbers are not budgets.
TRACE = os.environ.get("VERIFY_PERF_TRACE") == "1"
LOGLINE = re.compile(r"^\s*(\d+\.\d+)\s+\d+\s+\d+\s+\w\s+(\S+)\s*:\s?(.*)$")


def parse_framestats(text):
    """Every frame of every window in a `dumpsys gfxinfo framestats` dump: start (ms), duration (ms), flags."""
    frames = []
    cols = None
    for line in text.splitlines():
        line = line.strip()
        if line.startswith("Flags,"):
            cols = line.rstrip(",").split(",")
            continue
        if line.startswith("---PROFILEDATA---"):
            continue
        if cols is None or not line or not line[0].isdigit():
            continue
        vals = line.rstrip(",").split(",")
        if len(vals) < len(cols):
            continue
        row = dict(zip(cols, vals))
        try:
            iv = int(row["IntendedVsync"])
            done = int(row["FrameCompleted"])
            flags = int(row["Flags"])
            queued = int(row.get("SyncQueued") or 0)
            swap = int(row.get("SwapBuffers") or 0)
            handle = int(row.get("HandleInputStart") or 0)
            draw = int(row.get("DrawStart") or 0)
        except (KeyError, ValueError):
            continue
        if iv <= 0 or done <= 0:
            continue
        # ui: the main thread's part (late start + input, animation, layout, draw; Fabric mounts run
        # here). gpu: SwapBuffers to FrameCompleted, which on the emulator's software GPU
        # (swiftshader) is most of the frame and says nothing about the phone. app: input,
        # animation (Fabric mounts) and measure/layout, without the late start or the draw, where
        # the main thread waits on a RenderThread stuck in the emulator's eglSwapBuffers.
        frames.append({
            "startMs": iv / 1e6,
            "doneMs": done / 1e6,
            "ms": (done - iv) / 1e6,
            "uiMs": (queued - iv) / 1e6 if queued > iv else None,
            "gpuMs": (done - swap) / 1e6 if swap > 0 and done >= swap else None,
            "appMs": (draw - handle) / 1e6 if handle > 0 and draw >= handle else None,
            "flags": flags,
        })
    frames.sort(key=lambda f: f["startMs"])
    return frames


def pct(values, p):
    if not values:
        return None
    s = sorted(values)
    k = max(0, min(len(s) - 1, int(round(p / 100 * len(s) + 0.5)) - 1))
    return round(s[k], 1)


def frame_stats(frames, budget_ms):
    """Total frame time (FrameCompleted - IntendedVsync) and the main thread's part (ui)."""
    good = [f for f in frames if f["flags"] == 0]
    ms = [f["ms"] for f in good]
    if not ms:
        return {"frames": 0}
    ui = [f["uiMs"] for f in good if f.get("uiMs") is not None]
    out = {
        "frames": len(ms),
        "p50": pct(ms, 50),
        "p90": pct(ms, 90),
        "p99": pct(ms, 99),
        "max": round(max(ms), 1),
        "jankyPct": round(100 * sum(1 for v in ms if v > budget_ms) / len(ms), 1),
        "over2x": sum(1 for v in ms if v > 2 * budget_ms),
    }
    app = [f["appMs"] for f in good if f.get("appMs") is not None]
    if app:
        out.update({
            "appP50": pct(app, 50),
            "appP90": pct(app, 90),
            "appP99": pct(app, 99),
            "appMax": round(max(app), 1),
            "appOver2x": sum(1 for v in app if v > 2 * budget_ms),
        })
    if ui:
        out.update({
            "uiP50": pct(ui, 50),
            "uiP90": pct(ui, 90),
            "uiP99": pct(ui, 99),
            "uiMax": round(max(ui), 1),
            "uiJankyPct": round(100 * sum(1 for v in ui if v > budget_ms) / len(ui), 1),
            "uiOver2x": sum(1 for v in ui if v > 2 * budget_ms),
        })
    return out


def gaps(frames, after_ms, until_ms):
    """The longest stretch with no frame drawn between two times (a frozen screen)."""
    starts = sorted(f["startMs"] for f in frames if after_ms <= f["startMs"] <= until_ms)
    edges = [after_ms] + starts + [until_ms]
    return round(max(b - a for a, b in zip(edges, edges[1:])), 1)


def animation_start(frames, after_ms, vsync_ms, run=6):
    """The first frame after `after_ms` that begins a run of `run` frames at most 2 vsyncs apart: an animation."""
    fs = [f for f in frames if f["startMs"] >= after_ms - vsync_ms]
    for i in range(len(fs) - run + 1):
        window = fs[i : i + run]
        if all(window[j + 1]["startMs"] - window[j]["startMs"] <= 2.2 * vsync_ms for j in range(run - 1)):
            return window[0]
    return None


class ChatPerf:
    def __init__(self, r):
        self.r = r
        self.d = r.d
        self.out = {"bot": BOT, "seed": SEED, "cycles": CYCLES, "liveSeconds": LIVE_SECONDS, "runs": []}

    # ---- device helpers ----
    def logcat(self):
        raw = self.d.run("logcat", "-d", "-v", "monotonic", "-s", "HBPERF:I", "HBotsBack:I", "ReactNativeJS:I",
                         "FragmentManager:V", timeout=60)
        lines = []
        for line in raw.splitlines():
            m = LOGLINE.match(line)
            if m:
                lines.append((float(m.group(1)) * 1000.0, m.group(2), m.group(3)))
        return lines

    def last_mark(self, lines, name):
        hits = [t for t, tag, msg in lines if tag == "HBPERF" and msg.strip() == name]
        return hits[-1] if hits else None

    def reset_frames(self):
        self.d.sh(f"dumpsys gfxinfo {PKG} reset >/dev/null")

    def frames(self):
        return parse_framestats(self.d.sh(f"dumpsys gfxinfo {PKG} framestats", timeout=60))

    def marked(self, name, cmd):
        # `cmd input` talks to the running input service (no app_process start-up), so the two
        # marks bracket the injection within a few ms.
        self.d.sh(f"log -t HBPERF {name}0; {cmd}; log -t HBPERF {name}1")

    def transition(self, lines, frames, m0, m1):
        """When the screen stack changed natively after an input, and its first drawn frame.

        The native stack (react-native-screens) runs a fragment transaction for every push and
        pop; with log.tag.FragmentManager=VERBOSE its first log line marks the moment the native
        side started the transition (on 1.67.74 only after JS handled the input)."""
        res = {"markSpreadMs": round(m1 - m0, 1)}
        fm = [t for t, tag, msg in lines if tag == "FragmentManager" and t >= m0]
        if fm:
            res["toNativeMs"] = round(fm[0] - m0, 1)
            after = [f for f in frames if f["startMs"] >= fm[0]]
            if after:
                res["toFirstFrameMs"] = round(after[0]["doneMs"] - m0, 1)
        delivered = [(t, msg) for t, tag, msg in lines if tag == "HBotsBack" and t >= m0]
        if delivered:
            res["deliveredMs"] = round(delivered[0][0] - m0, 1)
            # "native pop" (the chat slides out without waiting on JS) or "to js" (handed on).
            res["backPath"] = "native" if "native pop" in delivered[0][1] else "js"
        return res

    # ---- the probe ----
    def run(self):
        r, d = self.r, self.d
        for k in ("window_animation_scale", "transition_animation_scale", "animator_duration_scale"):
            d.sh(f"settings put global {k} 1")
        d.sh("setprop log.tag.FragmentManager VERBOSE")
        d.sh("logcat -G 8M >/dev/null 2>&1 || true")
        refresh = re.search(r"(\d+(?:\.\d+)?)\s*fps", d.sh("dumpsys display | grep -m1 -o '[0-9.]* fps'") or "")
        fps = float(refresh.group(1)) if refresh else 60.0
        self.vsync = 1000.0 / fps
        self.out["fps"] = fps
        self.out["frameBudgetMs"] = round(self.vsync, 2)
        r.note(f"perf: display {fps:.0f} fps, frame budget {self.vsync:.1f} ms; seeding {SEED} reports into {BOT}")
        r.open_bot(BOT)
        t = time.time()
        for k in range(1, SEED + 1):
            r.say(BOT, f"PERFDOC{k}")
            time.sleep(0.6)
        self.out["seedSeconds"] = round(time.time() - t)
        time.sleep(2.0)
        r.say(BOT, f"PERFLIVE{LIVE_SECONDS}")
        self.live_started = time.time()
        time.sleep(1.5)
        self.out["layout"] = self.watch_layout(30.0)
        self.d.sh("cmd input keyevent 4")
        time.sleep(1.5)
        for cycle in range(1, CYCLES + 1):
            left = LIVE_SECONDS - (time.time() - self.live_started)
            run = {"cycle": cycle, "liveSecondsLeft": round(left)}
            run["open"] = self.open_chat()
            run["scroll"] = self.scroll()
            run["back"] = self.back()
            self.out["runs"].append(run)
            r.note("perf: cycle %d (%.0f s of the live turn left): open %s | scroll %s | back %s" % (
                cycle, left, self.brief(run["open"]), self.brief(run["scroll"]), self.brief(run["back"])))
            time.sleep(1.0)
        self.out["summary"] = self.summary()
        with open(f"{r.ev}/chat-perf.json", "w") as f:
            json.dump(self.out, f, indent=1)
        r.note("perf: summary " + json.dumps(self.out["summary"]))

    def brief(self, x):
        s = x.get("stats", {})
        extra = ""
        if x.get("backPath"):
            extra += f" path {x['backPath']}"
        for k in ("toNativeMs", "toFirstFrameMs", "deliveredMs", "longestGapMs", "tapToContentMs", "fromTapMs"):
            if x.get(k) is not None:
                extra += f" {k} {x[k]}"
        return (f"p50 {s.get('p50')} p90 {s.get('p90')} max {s.get('max')} janky {s.get('jankyPct')}% | "
                f"ui p50 {s.get('uiP50')} p90 {s.get('uiP90')} p99 {s.get('uiP99')} max {s.get('uiMax')} "
                f"janky {s.get('uiJankyPct')}% | app p99 {s.get('appP99')} max {s.get('appMax')} n {s.get('frames')}{extra}")

    def chats_row(self):
        self.r.to_chats()
        s, row = self.d.wait(lambda s: self.r.bot_row(s, BOT), 10)
        if not row:
            raise AssertionError(f"no {BOT} row on the Chats tab")
        return row.center

    def open_chat(self):
        x, y = self.chats_row()
        time.sleep(0.8)
        self.d.sh("logcat -c")
        self.reset_frames()
        self.marked("open", f"cmd input tap {x} {y}")
        time.sleep(2.2)
        frames = self.frames()
        lines = self.logcat()
        m0, m1 = self.last_mark(lines, "open0"), self.last_mark(lines, "open1")
        res = {"stats": frame_stats([f for f in frames if m0 is None or f["startMs"] >= m0], self.vsync)}
        if m0 is not None and m1 is not None:
            res.update(self.transition(lines, frames, m0, m1))
            res["longestGapMs"] = gaps(frames, m0, m0 + 1500)
        opens = [(t, msg) for t, tag, msg in lines if tag == "ReactNativeJS" and "[perf] chat-open-ms" in msg and (m0 is None or t >= m0)]
        if opens:
            t, msg = opens[-1]
            m = re.search(r"from-tap-ms (\d+)", msg)
            res["fromTapMs"] = int(m.group(1)) if m else None
            m = re.search(r"chat-open-ms (\d+)", msg)
            res["openMs"] = int(m.group(1)) if m else None
            res["openLine"] = msg[-160:]
            if m0 is not None:
                res["tapToContentMs"] = round(t - m0, 1)
        res["frames"] = [[round(f["ms"], 1), None if f["uiMs"] is None else round(f["uiMs"], 1), None if f.get("appMs") is None else round(f["appMs"], 1)] for f in frames]
        return res

    def scroll(self):
        w, h = self.d.width, self.d.height
        x = w // 2
        top, bottom = int(h * 0.35), int(h * 0.72)
        all_frames = []
        if TRACE:
            self.trace_n = getattr(self, "trace_n", 0) + 1
            self.d.sh(f"atrace --async_start -c -b 32768 -a {PKG} gfx view input sched freq")
        for _ in range(2):
            self.reset_frames()
            self.d.sh(f"cmd input swipe {x} {top} {x} {bottom} 180")  # older (list is inverted)
            time.sleep(0.9)
            self.d.sh(f"cmd input swipe {x} {bottom} {x} {top} 180")
            time.sleep(0.9)
            all_frames += self.frames()
        if TRACE:
            remote = f"/data/local/tmp/scroll-{self.trace_n}.trace"
            self.d.sh(f"atrace --async_stop > {remote} 2>/dev/null; true", timeout=60)
            self.d.run("pull", remote, f"{self.r.ev}/scroll-{self.trace_n}.trace")
        return {"stats": frame_stats(all_frames, self.vsync),
                "frames": [[round(f["ms"], 1), None if f["uiMs"] is None else round(f["uiMs"], 1), None if f.get("appMs") is None else round(f["appMs"], 1)] for f in all_frames]}

    def back(self):
        time.sleep(0.5)
        self.d.sh("logcat -c")
        self.reset_frames()
        self.marked("back", "cmd input keyevent 4")
        time.sleep(1.6)
        frames = self.frames()
        lines = self.logcat()
        m0, m1 = self.last_mark(lines, "back0"), self.last_mark(lines, "back1")
        res = {"stats": frame_stats([f for f in frames if m0 is None or f["startMs"] >= m0], self.vsync)}
        if m0 is not None and m1 is not None:
            res.update(self.transition(lines, frames, m0, m1))
            res["longestGapMs"] = gaps(frames, m0, m0 + 1000)
        res["frames"] = [[round(f["ms"], 1), None if f["uiMs"] is None else round(f["uiMs"], 1), None if f.get("appMs") is None else round(f["appMs"], 1)] for f in frames]
        return res

    # ---- layout: nothing but the header or the work row changed, so nothing may move ----
    def watch_layout(self, seconds):
        d = self.d
        samples = []
        end = time.time() + seconds
        while time.time() < end:
            s = d.dump()
            status = s.first(desc=r"(Working|Idle|Ready|Thinking|Waiting).*") or None
            sbottom = status.box[3] if status else 0
            lists = [n for n in s.nodes if n.cls.endswith("ScrollView") and n.box[1] > 0 and n.box[3] - n.box[1] > d.height // 3]
            lst = max(lists, key=lambda n: n.box[1]) if lists else None
            # The first text under the header: a chip, or the newest message's top line.
            texts = sorted((n for n in s.nodes if n.text and n.cls.endswith("TextView") and s.drawn(n) and n.box[1] >= sbottom), key=lambda n: n.box[1])
            anchor = texts[0] if texts else None
            samples.append({
                "t": round(time.time() - self.live_started, 2),
                "status": status.desc[:90] if status else None,
                "statusBox": list(status.box) if status else None,
                "listTop": lst.box[1] if lst else None,
                "anchor": anchor.text[:40] if anchor else None,
                "anchorTop": anchor.box[1] if anchor else None,
            })
            time.sleep(0.1)
        moves = {"statusHeight": 0, "listTop": 0, "anchorTop": 0}
        changes = 0
        for a, b in zip(samples, samples[1:]):
            if a["status"] == b["status"]:
                continue
            changes += 1
            if a["statusBox"] and b["statusBox"]:
                moves["statusHeight"] = max(moves["statusHeight"], abs((a["statusBox"][3] - a["statusBox"][1]) - (b["statusBox"][3] - b["statusBox"][1])))
            if a["listTop"] is not None and b["listTop"] is not None:
                moves["listTop"] = max(moves["listTop"], abs(a["listTop"] - b["listTop"]))
            if a["anchorTop"] is not None and b["anchorTop"] is not None and a["anchor"] == b["anchor"]:
                moves["anchorTop"] = max(moves["anchorTop"], abs(a["anchorTop"] - b["anchorTop"]))
        heights = sorted({sm["statusBox"][3] - sm["statusBox"][1] for sm in samples if sm["statusBox"]})
        self.r.note(f"perf: layout over {len(samples)} dumps, {changes} status changes, status heights {heights}, largest moves (px) {moves}")
        return {"samples": samples, "statusChanges": changes, "statusHeights": heights, "maxMovePx": moves}

    def summary(self):
        out = {}
        for kind in ("open", "scroll", "back"):
            frames = [{"ms": v[0], "uiMs": v[1], "appMs": v[2] if len(v) > 2 else None, "flags": 0} for run in self.out["runs"] for v in run[kind]["frames"]]
            st = frame_stats(frames, self.vsync)
            for key in ("toNativeMs", "toFirstFrameMs", "deliveredMs", "longestGapMs", "tapToContentMs", "fromTapMs", "markSpreadMs"):
                vals = [run[kind][key] for run in self.out["runs"] if run[kind].get(key) is not None]
                if vals:
                    st[key] = vals
                    st[key + "Median"] = round(statistics.median(vals), 1)
            paths = [run[kind]["backPath"] for run in self.out["runs"] if run[kind].get("backPath")]
            if paths:
                st["backPath"] = paths
            out[kind] = st
        out["layout"] = {k: self.out["layout"][k] for k in ("maxMovePx", "statusChanges", "statusHeights")}
        return out
