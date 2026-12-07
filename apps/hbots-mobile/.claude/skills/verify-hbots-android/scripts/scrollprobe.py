"""photo-scroll probe (1.67.87): does the plus sheet's embedded photo grid scroll through a big library?

Run through verify.sh with VERIFY_PROBE=photo-scroll. After the usual setup (pairing) it:
  1. turns the device's animations back on (verify.sh boots with them off), so a fling runs as it
     does on a phone;
  2. pushes PHOTOS (default 60) numbered, coloured photos into /sdcard/Pictures/scroll/;
  3. opens the plus sheet in the Developer chat and swipes up through the grid by finger (`input
     swipe` inside `attach-photos`) until the grid stops changing, a screenshot after each swipe,
     while `screenrecord` films it and `dumpsys gfxinfo` counts frames for the app and for the
     photo picker's own process (the grid is drawn there, in a SurfaceControlViewHost);
  4. taps three photos (order badges 1, 2, 3), checks the button reads `Add 3 photos`, taps it and
     counts 3 tray previews;
  5. opens the sheet again and drags its handle down: the sheet must close.

How far a swipe moved the grid is measured from two raw screenshots: each pixel row of the grid
votes for the offset at which it reappears in the other shot (rows that repeat, like gaps and flat
colour, do not vote). It passes when the swipes moved the grid at least 80% of the library's height
(PHOTOS / 3 rows of tiles). Writes <evidence>/photo-scroll.json and photo-scroll.mp4, and raises on
a failed step.
"""
import json
import os
import re
import struct
import subprocess
import threading
import time
import zlib

from perfprobe import frame_stats, parse_framestats

PKG = "com.haroutb5.hbots"
BOT = os.environ.get("VERIFY_SCROLL_BOT", "Developer")
PHOTOS = int(os.environ.get("VERIFY_SCROLL_PHOTOS", "60"))
SERVICE = "com.android.photopicker.core.embedded.EmbeddedService.BIND"
# Off switches for the two measurements that reach into other processes while the grid scrolls.
RECORD = os.environ.get("VERIFY_SCROLL_RECORD", "1") != "0"
GFX = os.environ.get("VERIFY_SCROLL_GFX", "1") != "0"

# 3x5 block digits, one string per row.
DIGITS = {
    "0": ["111", "101", "101", "101", "111"], "1": ["010", "110", "010", "010", "111"],
    "2": ["111", "001", "111", "100", "111"], "3": ["111", "001", "111", "001", "111"],
    "4": ["101", "101", "111", "001", "001"], "5": ["111", "100", "111", "001", "111"],
    "6": ["111", "100", "111", "101", "111"], "7": ["111", "001", "001", "001", "001"],
    "8": ["111", "101", "111", "101", "111"], "9": ["111", "101", "111", "001", "111"],
}


def numbered_png(path, n, size=360):
    """A solid colour square with `n` drawn large in white, as a PNG (stdlib only)."""
    hue = (n * 37) % 360
    c = 1.0
    x = 1 - abs((hue / 60) % 2 - 1)
    r, g, b = [(c, x, 0), (x, c, 0), (0, c, x), (0, x, c), (x, 0, c), (c, 0, x)][hue // 60]
    bg = bytes((int(40 + 160 * r), int(40 + 160 * g), int(40 + 160 * b)))
    text = str(n)
    cell = 30
    tw = len(text) * 4 * cell - cell
    x0, y0 = (size - tw) // 2, (size - 5 * cell) // 2
    rows = []
    for y in range(size):
        line = bytearray(bg * size)
        gy = (y - y0) // cell
        if 0 <= gy < 5 and y >= y0:
            for k, ch in enumerate(text):
                for gx, on in enumerate(DIGITS[ch][gy]):
                    if on == "1":
                        a = x0 + (k * 4 + gx) * cell
                        line[a * 3:(a + cell) * 3] = b"\xff" * (cell * 3)
        rows.append(b"\x00" + bytes(line))
    raw = zlib.compress(b"".join(rows), 6)

    def chunk(tag, data):
        return struct.pack(">I", len(data)) + tag + data + struct.pack(">I", zlib.crc32(tag + data) & 0xFFFFFFFF)

    with open(path, "wb") as f:
        f.write(b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", size, size, 8, 2, 0, 0, 0))
                + chunk(b"IDAT", raw) + chunk(b"IEND", b""))


class PhotoScroll:
    def __init__(self, r):
        self.r, self.d = r, r.d
        self.out = {"photos": PHOTOS, "swipes": []}

    def raw(self):
        """The screen as raw RGBA rows (no PNG decode): (width, rows of bytes)."""
        data = self.d.run("exec-out", "screencap", text=False)
        w, h, fmt = struct.unpack("<III", data[:12])
        head = len(data) - w * h * 4
        self.out.setdefault("rawHeader", {"bytes": len(data), "w": w, "h": h, "format": fmt, "head": head})
        return w, [data[head + y * w * 4: head + (y + 1) * w * 4] for y in range(h)]

    def shift(self, a, b, box):
        """How many pixels the grid's content moved up from shot `a` to shot `b` (negative: down).
        Only rows that changed vote, so a fixed band inside the box (the expanded picker's
        Photos/Collections chips) cannot outvote the photos. None when no changed row of `b` is
        found in `a` (moved further than the grid is tall); 0 when unchanged."""
        l, t, r_, bt = box
        top, bottom = t + 4, bt - 4
        pa = [hash(a[1][y][l * 4:r_ * 4]) for y in range(top, bottom)]
        pb = [hash(b[1][y][l * 4:r_ * 4]) for y in range(top, bottom)]
        if pa == pb:
            return 0
        where = {}
        for y, h in enumerate(pa):
            where.setdefault(h, []).append(y)
        votes = {}
        for y, h in enumerate(pb):
            if h == pa[y]:
                continue  # unchanged rows (the expanded picker's chips stay put) say nothing about the scroll
            ys = where.get(h)
            if ys and len(ys) <= 2:
                for ya in ys:
                    votes[ya - y] = votes.get(ya - y, 0) + 1
        if not votes:
            return None
        dy, n = max(votes.items(), key=lambda kv: kv[1])
        return dy if n >= 20 else None

    def picker_pkg(self):
        m = re.search(r"packageName=(\S+)", self.d.sh(f"cmd package query-services -a {SERVICE}") or "")
        return m.group(1) if m else None

    def gfx(self, pkg, reset=False):
        if reset:
            self.d.sh(f"dumpsys gfxinfo {pkg} reset >/dev/null")
            return None
        return parse_framestats(self.d.sh(f"dumpsys gfxinfo {pkg} framestats", timeout=60))

    def open_sheet(self):
        r, d = self.r, self.d
        d.tap_xy(*r.h["plus"])
        time.sleep(1.2)
        s, grid = d.wait(lambda s: s.first(rid="attach-photos"), 6)
        time.sleep(2.5)
        return d.dump(), grid

    def handle_drag(self, s, ms=450):
        """Drag the sheet's handle down 900 px; True when the sheet is gone 1.5 s later."""
        d = self.d
        close = min((n for n in s.find(desc="Close") if n.clickable), key=lambda n: (n.box[2] - n.box[0]) * (n.box[3] - n.box[1]), default=None)
        if close is None:
            return None
        hy = close.box[1] - 12 - 30
        d.swipe(540, hy, 540, hy + 900, ms)
        time.sleep(1.5)
        s = d.dump()
        return not s.first(rid="attach-camera")

    def input_state(self, tag):
        with open(os.path.join(self.r.ev, f"debug-input-{tag}.txt"), "w") as f:
            for cmd in ("dumpsys window | grep -E 'mCurrentFocus|mFocusedApp|mFocusedWindow'",
                        "dumpsys input | sed -n '/Input Dispatcher State/,/Configuration/p' | grep -iE 'FocusedWindow|TouchState|Window #|name=|touchableRegion|frame=' | head -80"):
                f.write(f"$ {cmd}\n{self.d.sh(cmd, timeout=60)}\n")

    def finger_drag(self, s, steps=12, step=60):
        """The handle dragged down by single motion events, each its own `input` call (a slow finger)."""
        d = self.d
        close = min((n for n in s.find(desc="Close") if n.clickable), key=lambda n: (n.box[2] - n.box[0]) * (n.box[3] - n.box[1]), default=None)
        if close is None:
            return None
        hy = close.box[1] - 12 - 30
        cmd = f"input motionevent DOWN 540 {hy}; " + "".join(f"input motionevent MOVE 540 {hy + step * k}; " for k in range(1, steps + 1)) + f"input motionevent UP 540 {hy + step * steps}"
        d.sh(cmd, timeout=60)
        time.sleep(1.5)
        return not d.dump().first(desc="Close", rid=None) or not any(n.clickable and (n.box[2] - n.box[0]) < 300 for n in d.dump().find(desc="Close"))

    def debug(self):
        """VERIFY_SCROLL_DEBUG=1: which host inputs still work before and after the grid was touched."""
        r, d = self.r, self.d
        out = {}
        r.open_bot(BOT)
        if os.environ.get("VERIFY_SCROLL_DEBUG_DRAG") == "2":
            # Where a handle touch goes: hold a finger there and read the input dispatcher, then drag
            # from several heights and from the title, with the app's React Native log around it.
            s, _ = self.open_sheet()
            d.sh("logcat -c")
            close = min((n for n in s.find(desc="Close") if n.clickable), key=lambda n: (n.box[2] - n.box[0]) * (n.box[3] - n.box[1]))
            top = close.box[1]
            hy = top - 42
            d.sh(f"input motionevent DOWN 540 {hy}; input motionevent MOVE 540 {hy + 40}; input motionevent MOVE 540 {hy + 120}")
            held = d.sh("dumpsys input | grep -A12 -E 'TouchStatesByDisplay'", timeout=60)
            r.shot("debug-h-held")
            d.sh(f"input motionevent MOVE 540 {hy + 400}; input motionevent UP 540 {hy + 400}")
            time.sleep(1.5)
            out["h_heldClosed"] = not d.dump().first(rid="attach-camera")
            for tag, y in (("hy-15", top - 15), ("hy-60", top - 60), ("title", top + 40)):
                if not d.dump().first(rid="attach-camera"):
                    s, _ = self.open_sheet()
                d.swipe(540, y, 540, y + 900, 600)
                time.sleep(1.5)
                out[f"i_drag_{tag}"] = not d.dump().first(rid="attach-camera")
            if d.dump().first(rid="attach-camera"):
                d.key(4)
                time.sleep(1.5)
            d.sh("log -t SHEETDBG '--- chat options ---'")
            more = [n for n in d.dump().nodes if n.clickable and n.center[0] > 900 and n.center[1] < 300]
            if more:
                d.tap(more[0])
                time.sleep(1.5)
                out["j_moreHandle"] = self.handle_drag(d.dump())
            log = d.sh("logcat -d | grep -E 'SHEETDBG|ReactNative|HbotsPhotoStrip' | tail -300", timeout=60)
            with open(os.path.join(r.ev, "debug-held.txt"), "w") as f:
                f.write(f"close.top {top} hy {hy}\n{held}\n--- logcat ---\n{log}\n")
            r.note(f"scroll debug: {out}")
            with open(os.path.join(r.ev, "scroll-debug-held.json"), "w") as f:
                json.dump(out, f, indent=1)
            return
        if os.environ.get("VERIFY_SCROLL_DEBUG_DRAG") == "1":
            s, _ = self.open_sheet()
            # Is the app busy while the sheet sits idle? Thread CPU and how many frames it draws in 3 s.
            app = "com.haroutb5.hbots"
            pid = (d.sh(f"pidof {app}") or "").strip().split(" ")[0]
            d.sh(f"dumpsys gfxinfo {app} reset >/dev/null")
            busy = d.sh(f"top -H -b -n 2 -d 3 -p {pid} | head -60", timeout=30)
            idle_frames = d.sh(f"dumpsys gfxinfo {app} | grep -E 'Total frames rendered|Janky frames'", timeout=30)
            with open(os.path.join(r.ev, "debug-busy.txt"), "w") as f:
                f.write(f"pid {pid}\n{busy}\n--- frames in ~6s idle ---\n{idle_frames}\n")
            out["idleFrames"] = (idle_frames or "").strip().splitlines()[:1]
            s = d.dump()
            rec = "/sdcard/debug-drag.mp4"
            recorder = threading.Thread(target=lambda: d.sh(f"screenrecord --time-limit 12 {rec}", timeout=30), daemon=True)
            recorder.start()
            time.sleep(1.0)
            out["f_attachFingerDrag"] = self.finger_drag(s)
            recorder.join(timeout=20)
            d.run("pull", rec, os.path.join(r.ev, "debug-drag.mp4"))
            r.shot("debug-f-after-finger-drag")
            if d.dump().first(rid="attach-camera"):
                d.key(4)
                time.sleep(1.5)
            s = d.dump()
            more = [n for n in s.nodes if n.clickable and s.drawn(n) and n.center[0] > 900 and n.center[1] < 300]
            out["g_moreNode"] = repr(more[0]) if more else None
            if more:
                d.tap(more[0])
                time.sleep(1.5)
                s = d.dump()
                r.shot("debug-g-more-open")
                out["g_moreSheetHandleSwipe"] = self.handle_drag(s) if s.first(desc="Close") else None
                r.shot("debug-g-after-swipe")
                if out["g_moreSheetHandleSwipe"] is False:
                    out["g_moreSheetFingerDrag"] = self.finger_drag(d.dump())
                    r.shot("debug-g-after-finger-drag")
            r.note(f"scroll debug: {out}")
            with open(os.path.join(r.ev, "scroll-debug-drag.json"), "w") as f:
                json.dump(out, f, indent=1)
            return
        s, _ = self.open_sheet()
        r.shot("debug-a-open")
        self.input_state("a-fresh")
        out["a_handleDragFresh"] = self.handle_drag(s)
        out["a_handleDragFreshSlow"] = None
        r.shot("debug-a-after-drag")
        if not out["a_handleDragFresh"]:
            out["a_handleDragFreshSlow"] = self.handle_drag(d.dump(), 1500)
            r.shot("debug-a-after-slow-drag")
            if d.dump().first(rid="attach-camera"):
                d.key(4)
                time.sleep(1.5)
        s, grid = self.open_sheet()
        close = min((n for n in s.find(desc="Close") if n.clickable), key=lambda n: (n.box[2] - n.box[0]) * (n.box[3] - n.box[1]))
        d.tap(close)
        time.sleep(1.5)
        out["b_closeButtonFresh"] = not d.dump().first(rid="attach-camera")
        s, grid = self.open_sheet()
        l, t, rt, b = grid.box
        d.swipe((l + rt) // 2, b - 80, (l + rt) // 2, t + 80, 300)
        time.sleep(2.0)
        r.shot("debug-c-after-swipe")
        self.input_state("c-after-swipe")
        out["c_handleDragAfterSwipe"] = self.handle_drag(d.dump())
        r.shot("debug-c-after-drag")
        if not out["c_handleDragAfterSwipe"]:
            s = d.dump()
            close = min((n for n in s.find(desc="Close") if n.clickable), key=lambda n: (n.box[2] - n.box[0]) * (n.box[3] - n.box[1]), default=None)
            if close:
                d.tap(close)
                time.sleep(1.5)
            out["d_closeButtonAfterSwipe"] = not d.dump().first(rid="attach-camera")
            r.shot("debug-d-after-close")
            if not out["d_closeButtonAfterSwipe"]:
                d.key(4)
                time.sleep(1.5)
                out["e_backAfterSwipe"] = not d.dump().first(rid="attach-camera")
        r.note(f"scroll debug: {out}")
        with open(os.path.join(r.ev, "scroll-debug.json"), "w") as f:
            json.dump(out, f, indent=1)

    def run(self):
        r, d = self.r, self.d
        if os.environ.get("VERIFY_SCROLL_DEBUG") == "1":
            return self.debug()
        for k in ("window_animation_scale", "transition_animation_scale", "animator_duration_scale"):
            d.sh(f"settings put global {k} 1")
        refresh = re.search(r"(\d+(?:\.\d+)?)\s*fps", d.sh("dumpsys display | grep -m1 -o '[0-9.]* fps'") or "")
        fps = float(refresh.group(1)) if refresh else 60.0
        budget = 1000.0 / fps
        self.out.update({"fps": fps, "frameBudgetMs": round(budget, 2)})

        # 2. a library bigger than any first screen
        src = os.path.join(r.ev, "scroll-photos")
        os.makedirs(src, exist_ok=True)
        for n in range(1, PHOTOS + 1):
            numbered_png(os.path.join(src, f"scroll-{n:02d}.png"), n)
        d.sh("rm -rf /sdcard/Pictures/scroll && mkdir -p /sdcard/Pictures/scroll")
        for n in range(1, PHOTOS + 1):
            d.run("push", os.path.join(src, f"scroll-{n:02d}.png"), f"/sdcard/Pictures/scroll/scroll-{n:02d}.png", check=True)
            d.sh(f"am broadcast -a android.intent.action.MEDIA_SCANNER_SCAN_FILE -d file:///sdcard/Pictures/scroll/scroll-{n:02d}.png >/dev/null")
        time.sleep(3)
        count = (d.sh("content query --uri content://media/external/images/media --projection _id | grep -c Row") or "0").strip()
        self.out["mediaStoreImages"] = int(count) if count.isdigit() else count
        r.note(f"scroll: pushed {PHOTOS} photos, MediaStore lists {count} images, display {fps:.0f} fps")

        # 3. open the sheet and swipe through the grid
        picker = self.picker_pkg()
        self.out["pickerPackage"] = picker
        r.open_bot(BOT)
        d.tap_xy(*r.h["plus"])
        time.sleep(1.2)
        s, grid = d.wait(lambda s: s.first(rid="attach-photos"), 6)
        if not grid:
            r.shot("scroll-fail-nogrid")
            raise AssertionError("plus sheet has no photo grid")
        time.sleep(2.5)  # the session opens and draws its first page
        box = grid.box
        self.out["gridBox"] = box
        r.shot("scroll-00-open")
        l, t, rt, b = box
        x = (l + rt) // 2
        y1, y2 = b - 80, t + 80
        rec = "/sdcard/photo-scroll.mp4"
        d.sh(f"rm -f {rec}")
        recorder = threading.Thread(target=lambda: d.sh(f"screenrecord --time-limit 40 --bit-rate 6000000 {rec}", timeout=60), daemon=True)
        if RECORD:
            recorder.start()
            time.sleep(1.0)
        self.out.update({"record": RECORD, "gfx": GFX})
        for pkg in (PKG, picker) if GFX else ():
            if pkg:
                self.gfx(pkg, reset=True)
        prev = self.raw()
        still = 0
        moved = 0
        total = 0
        tall = b - t
        for k in range(1, 21):
            d.swipe(x, y1, x, y2, 300)
            time.sleep(1.4)  # let a fling settle
            cur = self.raw()
            dy = self.shift(prev, cur, box)
            prev = cur
            r.shot(f"scroll-{k:02d}")
            self.out.setdefault("rawGridHash", []).append(hash(b"".join(cur[1][y][l * 4:rt * 4] for y in range(t, b, 50))) & 0xFFFFFFFF)
            px = tall if dy is None else dy
            total += px
            self.out["swipes"].append({"swipe": k, "movedPx": px, "beyondView": dy is None})
            r.note(f"scroll: swipe {k} moved the grid {'more than its height' if dy is None else f'{dy} px'}")
            if px > 40:
                moved += 1
                still = 0
            else:
                still += 1
                if still >= 2:
                    break
        tile = (rt - l) // 3
        library = -(-PHOTOS // 3) * tile
        self.out.update({"swipesThatMoved": moved, "totalMovedPx": total, "libraryPx": library})
        if moved < 3:
            with open(os.path.join(r.ev, "scroll-diag.txt"), "w") as f:
                for cmd in ("dumpsys window | grep -E 'mCurrentFocus|mFocusedApp|mFocusedWindow|mInputMethodTarget'",
                            "dumpsys input | grep -iE -A4 'FocusedWindows|TouchStates|TouchedWindows|Monitors'",
                            "dumpsys SurfaceFlinger --list | grep -iE 'photopicker|hbots|SurfaceView|Embedded'",
                            "dumpsys activity processes | grep -iE 'photopicker|haroutb5' | head -20",
                            f"pid=$(pidof {picker}); echo pid=$pid; ps -T -o TID,STAT,WCHAN,CMD -p $pid | head -60",
                            f"dumpsys gfxinfo {picker} | head -60",
                            "dumpsys SurfaceFlinger | grep -A12 -E 'SurfaceControlViewHost.com.google.android.photopicker|SurfaceView.*BLAST' | head -80"):
                    f.write(f"$ {cmd}\n{d.sh(cmd, timeout=60)}\n")
            for k in range(3):
                time.sleep(5)
                r.shot(f"scroll-stall-{k}")
        if GFX:
            self.out["appFrames"] = frame_stats(self.gfx(PKG), budget)
            if picker:
                self.out["pickerFrames"] = frame_stats(self.gfx(picker), budget)
        # back up to the top, as a user would after looking
        for _ in range(moved + 2):
            d.swipe(x, y2, x, y1, 200)
            time.sleep(0.5)
        time.sleep(1.5)
        r.shot("scroll-back-top")
        if RECORD:
            recorder.join(timeout=50)
            d.run("pull", rec, os.path.join(r.ev, "photo-scroll.mp4"))
        r.note(f"scroll: {moved} swipes moved the grid {total} px in all (library about {library} px); app frames {self.out.get('appFrames')}; picker frames {self.out.get('pickerFrames')}")

        # 4. pick three in the first row, then Add
        w = (rt - l) // 3
        s = d.dump()
        py = d.photo_row_y((l, t, rt, b))
        self.out["pickRowY"] = py
        for k in range(3):
            d.tap_xy(l + w * k + w // 2, py)
            time.sleep(0.7)
        s, add = d.wait(lambda s: s.first(text="Add 3 photos"), 5)
        r.shot("scroll-picked-badges")
        self.out["addLabelAfter3"] = bool(add)
        if add:
            d.tap(add)
            time.sleep(1.5)
        s = d.dump()
        previews = sorted({n.desc for n in s.find(desc=r"Preview .*")})
        r.shot("scroll-tray")
        self.out["trayPreviews"] = len(previews)
        r.note(f"scroll: 'Add 3 photos' shown {bool(add)}, tray previews {len(previews)}")

        # 5. reopen the sheet and drag the handle down
        d.tap_xy(*r.h["plus"])
        time.sleep(1.2)
        s, _ = d.wait(lambda s: s.first(rid="attach-camera"), 6)
        # The handle (20 dp) sits right above the header (52 dp), whose Close button (44 dp) is centred in it.
        close = min((n for n in s.find(desc="Close") if n.clickable), key=lambda n: (n.box[2] - n.box[0]) * (n.box[3] - n.box[1]), default=None)
        closed = False
        if s.first(rid="attach-camera") and close:
            hy = close.box[1] - 12 - 30
            self.out["handleY"] = hy
            d.swipe(540, hy, 540, hy + 900, 450)
            time.sleep(1.5)
            s = d.dump()
            closed = not s.first(rid="attach-camera") and not s.first(rid="attach-photos")
        r.shot("scroll-handle-closed")
        self.out["handleDragCloses"] = closed
        r.note(f"scroll: handle drag closed the sheet {closed}")
        with open(os.path.join(r.ev, "photo-scroll.json"), "w") as f:
            json.dump(self.out, f, indent=1)

        fails = []
        if total < 0.8 * library:
            fails.append(f"the swipes moved the grid {total} px, under 80% of the {library} px a library of {PHOTOS} photos is tall")
        if not self.out["addLabelAfter3"]:
            fails.append("three taps did not make the button 'Add 3 photos'")
        if self.out["trayPreviews"] != 3:
            fails.append(f"tray shows {self.out['trayPreviews']} previews (want 3)")
        if not closed:
            fails.append("dragging the handle down did not close the sheet")
        if fails:
            raise AssertionError("; ".join(fails))
        r.note("scroll: PASS")
