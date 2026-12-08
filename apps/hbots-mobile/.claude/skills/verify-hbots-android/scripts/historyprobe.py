"""history-scroll probe (1.67.90): does scrolling up load older messages by itself, without a jump, to the first message?

Run through verify.sh with VERIFY_PROBE=history-scroll. After the usual setup (pairing) it:
  1. seeds TURNS (default 48) user turns in the Developer chat, "hist 01" to "hist 48", each padded
     to several lines so the history spans 3+ pages (a page is at most 10 user turns);
  2. clears the app's data and pairs again, so the chat opens cold with only its newest page;
  3. opens the chat and drags it down (toward older messages) with a slow finger: single motion
     events with a hold before the lift, so there is no fling. After each drag it dumps the screen
     every ~0.4 s for SETTLE seconds with no input; a visible "hist NN" message that moves more
     than JUMP_PX between two of those dumps is a jump (a page added above must not move it);
  4. stops when "hist 01" is on screen. A "Load earlier messages" button or the retry row
     ("Retry loading earlier messages") showing at any point fails it, as do 3 drags in a row
     that bring no older message;
  5. films the whole scroll with screenrecord in segments (it stops itself at 180 s).

Writes <evidence>/history-scroll.json and history-scroll-<n>.mp4, and raises on failure.
"""
import json
import os
import re
import threading
import time

TURNS = int(os.environ.get("VERIFY_HISTORY_TURNS", "48"))
BOT = os.environ.get("VERIFY_HISTORY_BOT", "Developer")
JUMP_PX = int(os.environ.get("VERIFY_HISTORY_JUMP_PX", "4"))
SETTLE = float(os.environ.get("VERIFY_HISTORY_SETTLE", "3.0"))
MAX_DRAGS = int(os.environ.get("VERIFY_HISTORY_MAX_DRAGS", "80"))
RECORD = os.environ.get("VERIFY_HISTORY_RECORD", "1") != "0"
SEGMENT_S = 170
PAD = ("alpha bravo charlie delta echo foxtrot golf hotel india juliet kilo lima mike november oscar papa "
       "quebec romeo sierra tango uniform victor whiskey xray yankee zulu one two three four five six seven")
HIST = re.compile(r"(?s).*\bhist (\d\d)\b.*")


def hist_nodes(s, top=0, bottom=None):
    """{n: box} for each drawn message inside the list band [top, bottom] that shows "hist NN" (in its
    text or, merged, its content-desc). The band keeps out the header, whose subtitle is the thread
    title ("hist 01 ...")."""
    out = {}
    for node in s.nodes:
        if not s.drawn(node):
            continue
        cy = node.center[1]
        if cy < top or (bottom is not None and cy > bottom):
            continue
        m = HIST.fullmatch(node.text or "") or HIST.fullmatch(node.desc or "")
        if m:
            n = int(m.group(1))
            # the innermost node wins (smallest box), so a row merging several texts does not hide one
            area = (node.box[2] - node.box[0]) * (node.box[3] - node.box[1])
            if n not in out or area < out[n][1]:
                out[n] = (node.box, area)
    return {n: box for n, (box, _) in out.items()}


def drift(a, b, top, bottom):
    """Largest move (px) of a message fully inside [top, bottom] in both dumps; None when none is."""
    worst = None
    for n, box in a.items():
        other = b.get(n)
        if other is None:
            continue
        if not (box[1] > top and box[3] < bottom and other[1] > top and other[3] < bottom):
            continue
        if (box[3] - box[1]) != (other[3] - other[1]):
            continue  # clipped differently: not a fair comparison
        d = max(abs(box[1] - other[1]), abs(box[3] - other[3]))
        worst = d if worst is None else max(worst, d)
    return worst


class Recorder:
    """screenrecord in back-to-back segments (each stops itself at SEGMENT_S), pulled at the end."""

    def __init__(self, d, ev):
        self.d, self.ev = d, ev
        self.stop_flag = False
        self.segments = []
        self.thread = threading.Thread(target=self.loop, daemon=True)

    def loop(self):
        k = 0
        while not self.stop_flag:
            k += 1
            path = f"/sdcard/history-scroll-{k}.mp4"
            self.segments.append(path)
            self.d.sh(f"rm -f {path}; screenrecord --time-limit {SEGMENT_S} --bit-rate 6000000 {path}", timeout=SEGMENT_S + 30)

    def start(self):
        self.thread.start()
        time.sleep(1.0)

    def stop(self):
        self.stop_flag = True
        self.d.sh("pkill -INT screenrecord")
        self.thread.join(timeout=30)
        time.sleep(1.0)
        pulled = []
        for k, path in enumerate(self.segments, 1):
            local = os.path.join(self.ev, f"history-scroll-{k}.mp4")
            self.d.run("pull", path, local)
            if os.path.exists(local) and os.path.getsize(local) > 0:
                pulled.append(local)
        return pulled


class HistoryScroll:
    def __init__(self, r):
        self.r, self.d = r, r.d
        self.out = {"turns": TURNS, "jumpLimitPx": JUMP_PX, "settleSeconds": SETTLE, "drags": []}
        self.forbidden = []

    def wait_idle(self, timeout=20):
        """The turn is over: no Stop button in two dumps in a row."""
        end = time.time() + timeout
        quiet = 0
        while time.time() < end:
            s = self.d.dump()
            if s.first(desc="Stop"):
                quiet = 0
            else:
                quiet += 1
                if quiet >= 2:
                    return True
            time.sleep(0.4)
        return False

    def seed(self):
        r = self.r
        r.open_bot(BOT)
        t0 = time.time()
        for n in range(1, TURNS + 1):
            r.say(BOT, f"hist {n:02d} {PAD}")
            if not self.wait_idle():
                r.note(f"history: turn {n:02d} still running after 20 s, going on")
        self.out["seedSeconds"] = round(time.time() - t0)
        r.shot("history-00-seeded")
        r.note(f"history: seeded {TURNS} turns in {self.out['seedSeconds']} s")

    def reopen_cold(self):
        r, d = self.r, self.d
        d.sh("am force-stop com.haroutb5.hbots")
        d.sh("pm clear com.haroutb5.hbots")
        d.sh("pm grant com.haroutb5.hbots android.permission.POST_NOTIFICATIONS")
        d.sh("monkey -p com.haroutb5.hbots -c android.intent.category.LAUNCHER 1")
        r.h = {}
        r.pair()
        r.srv("fakepush", r.a.srv)
        s, n = d.wait(lambda s: r.bot_row(s, BOT), 30)
        if not n:
            r.shot("history-fail-no-bots")
            raise AssertionError("bots list empty after pairing again")
        r.learn(s)
        r.note("history: app data cleared and paired again, opening the chat cold")

    def check_forbidden(self, s, where):
        if s.first(text=r"(?i)load earlier messages") or s.first(desc=r"(?i)load earlier messages"):
            self.forbidden.append(f"'Load earlier messages' shown ({where})")
        if s.first(desc="Retry loading earlier messages") or s.first(text=r"Couldn.t load earlier messages.*"):
            self.forbidden.append(f"retry row shown ({where})")

    def drag(self, x, y_from, y_to, steps=10):
        """A slow finger: down, `steps` moves, a hold at the end (no velocity), up. No fling follows."""
        d = self.d
        d.sh(f"input motionevent DOWN {x} {y_from}")
        for k in range(1, steps + 1):
            d.sh(f"input motionevent MOVE {x} {y_from + (y_to - y_from) * k // steps}")
        time.sleep(0.3)
        d.sh(f"input motionevent MOVE {x} {y_to}")
        time.sleep(0.2)
        d.sh(f"input motionevent UP {x} {y_to}")

    def run(self):
        r, d = self.r, self.d
        self.seed()
        self.reopen_cold()
        s = r.open_bot(BOT)
        time.sleep(2.0)
        s = d.dump()
        r.shot("history-01-open-cold")
        field = r.composer_field(s)
        # the list starts under the header and its status row (back button, then "Idle · model")
        status = s.first(text=r"Idle|Working.*") or s.first(desc=r"Idle|Working.*")
        top = (status.box[3] + 10) if status else int(d.height * 0.16)
        bottom = (field.box[1] - 40) if field else int(d.height * 0.8)
        first_view = hist_nodes(s, top, bottom)
        self.out.update({"listTop": top, "listBottom": bottom, "openShows": sorted(first_view)})
        self.check_forbidden(s, "on open")
        if not first_view:
            raise AssertionError("the chat opened with no 'hist NN' message on screen")
        if min(first_view) <= TURNS - 20:
            raise AssertionError(f"the cold open already shows hist {min(first_view):02d}: it did not open on the newest page, so no page load is tested")
        oldest = min(first_view)
        x = d.width // 2
        y_from = top + (bottom - top) // 4
        y_to = bottom - (bottom - top) // 6
        rec = Recorder(d, r.ev)
        if RECORD:
            rec.start()
        t0 = time.time()
        reached = None
        spinner_seen = 0
        empty = 0
        max_jump = 0
        try:
            for k in range(1, MAX_DRAGS + 1):
                self.drag(x, y_from, y_to)
                time.sleep(0.25)
                prev = hist_nodes(d.dump(), top, bottom)
                worst = 0
                spin = False
                seen = set(prev)
                end = time.time() + SETTLE
                while time.time() < end:
                    s = d.dump()
                    self.check_forbidden(s, f"after drag {k}")
                    if s.first(desc="Loading earlier messages"):
                        spin = True
                    cur = hist_nodes(s, top, bottom)
                    seen |= set(cur)
                    dd = drift(prev, cur, top, bottom)
                    if dd is not None:
                        worst = max(worst, dd)
                    prev = cur
                    time.sleep(0.25)
                spinner_seen += 1 if spin else 0
                max_jump = max(max_jump, worst)
                new_oldest = min(seen) if seen else oldest
                self.out["drags"].append({"drag": k, "oldestOnScreen": min(prev) if prev else None, "oldestSeen": new_oldest,
                                          "stillDriftPx": worst, "spinner": spin, "t": round(time.time() - t0, 1)})
                if worst > JUMP_PX:
                    r.shot(f"history-jump-{k:02d}")
                    r.note(f"history: drag {k}: a visible message moved {worst} px with no input")
                if k % 5 == 0 or new_oldest < oldest:
                    r.shot(f"history-drag-{k:02d}")
                r.note(f"history: drag {k}: oldest seen hist {new_oldest:02d}, still drift {worst} px, spinner {spin}")
                if new_oldest < oldest:
                    oldest, empty = new_oldest, 0
                else:
                    empty += 1
                if oldest == 1:
                    reached = round(time.time() - t0, 1)
                    break
                if empty >= 3:
                    break
            time.sleep(1.5)
            s = d.dump()
            self.check_forbidden(s, "at the end")
            r.shot("history-99-end")
        finally:
            mp4s = rec.stop() if RECORD else []
        self.out.update({"reachedFirst": oldest == 1, "secondsToFirst": reached, "oldestSeen": oldest,
                         "dragCount": len(self.out["drags"]), "maxStillDriftPx": max_jump,
                         "dragsWithSpinner": spinner_seen, "forbidden": sorted(set(self.forbidden)), "recordings": mp4s})
        fails = []
        if oldest != 1:
            fails.append(f"scrolling stopped at hist {oldest:02d}, never reached hist 01")
        if max_jump > JUMP_PX:
            fails.append(f"a visible message moved {max_jump} px with no input (limit {JUMP_PX})")
        if self.forbidden:
            fails.append("; ".join(sorted(set(self.forbidden))))
        self.out["verdict"] = "FAIL" if fails else "PASS"
        self.out["failures"] = fails
        with open(os.path.join(r.ev, "history-scroll.json"), "w") as f:
            json.dump(self.out, f, indent=1)
        r.note(f"history: {self.out['verdict']}: reached hist 01 {oldest == 1} in {reached} s, {len(self.out['drags'])} drags, "
               f"max still drift {max_jump} px, spinner seen on {spinner_seen} drags, recordings {len(mp4s)}")
        if fails:
            raise AssertionError("; ".join(fails))
