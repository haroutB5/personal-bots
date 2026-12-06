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

A swipe "moved" when more than 20% of the grid's pixel rows changed. Writes
<evidence>/photo-scroll.json and photo-scroll.mp4, and raises on a failed step.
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
        w, h = struct.unpack("<II", data[:8])
        head = len(data) - w * h * 4
        return w, [data[head + y * w * 4: head + (y + 1) * w * 4] for y in range(h)]

    def changed(self, a, b, box):
        l, t, r_, bt = box
        rows = range(t + 4, bt - 4, 3)
        diff = sum(1 for y in rows if a[1][y][l * 4:r_ * 4] != b[1][y][l * 4:r_ * 4])
        return diff / max(1, len(rows))

    def picker_pkg(self):
        m = re.search(r"packageName=(\S+)", self.d.sh(f"cmd package query-services -a {SERVICE}") or "")
        return m.group(1) if m else None

    def gfx(self, pkg, reset=False):
        if reset:
            self.d.sh(f"dumpsys gfxinfo {pkg} reset >/dev/null")
            return None
        return parse_framestats(self.d.sh(f"dumpsys gfxinfo {pkg} framestats", timeout=60))

    def run(self):
        r, d = self.r, self.d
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
        recorder.start()
        time.sleep(1.0)
        for pkg in (PKG, picker):
            if pkg:
                self.gfx(pkg, reset=True)
        prev = self.raw()
        still = 0
        moved = 0
        for k in range(1, 16):
            d.swipe(x, y1, x, y2, 300)
            time.sleep(1.4)  # let a fling settle
            cur = self.raw()
            frac = self.changed(prev, cur, box)
            prev = cur
            r.shot(f"scroll-{k:02d}")
            self.out["swipes"].append({"swipe": k, "gridRowsChanged": round(frac, 3)})
            r.note(f"scroll: swipe {k} changed {frac:.0%} of the grid rows")
            if frac > 0.2:
                moved += 1
                still = 0
            else:
                still += 1
                if still >= 2:
                    break
        self.out["swipesThatMoved"] = moved
        app = self.gfx(PKG)
        self.out["appFrames"] = frame_stats(app, budget)
        if picker:
            self.out["pickerFrames"] = frame_stats(self.gfx(picker), budget)
        # back up to the top, as a user would after looking
        for _ in range(moved + 2):
            d.swipe(x, y2, x, y1, 200)
            time.sleep(0.5)
        time.sleep(1.5)
        r.shot("scroll-back-top")
        recorder.join(timeout=50)
        d.run("pull", rec, os.path.join(r.ev, "photo-scroll.mp4"))
        r.note(f"scroll: {moved} swipes moved the grid; app frames {self.out['appFrames']}; picker frames {self.out.get('pickerFrames')}")

        # 4. pick three in the first row, then Add
        w = (rt - l) // 3
        s = d.dump()
        for k in range(3):
            d.tap_xy(l + w * k + w // 2, t + w // 2 + 40)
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
        s, title = d.wait(lambda s: s.first(rid="attach-camera") and s.first(text="Add"), 6)
        sheet_open = bool(s.first(rid="attach-camera"))
        title = s.first(text="Add")
        closed = False
        if sheet_open and title:
            hy = title.box[1] - 16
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
        if moved < 3:
            fails.append(f"only {moved} swipes moved the grid (want 3 or more through {PHOTOS} photos)")
        if not self.out["addLabelAfter3"]:
            fails.append("three taps did not make the button 'Add 3 photos'")
        if self.out["trayPreviews"] != 3:
            fails.append(f"tray shows {self.out['trayPreviews']} previews (want 3)")
        if not closed:
            fails.append("dragging the handle down did not close the sheet")
        if fails:
            raise AssertionError("; ".join(fails))
        r.note("scroll: PASS")
