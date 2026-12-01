"""Flow 15: zoom, pan, double tap and landscape in the Computer tab's full-screen live view (1.67.80).

The source is the throwaway server's own headless Brave (the browser source), showing a test page served here on
127.0.0.1: a grid of cells with one magenta target. Nothing touches Harout's desktop or his Brave. The picture's zoom is
measured from the magenta cell in raw screenshots; a click is proven by the test page's own request log (/hit/<cell>),
the browser viewport by /vp/<w>x<h>. Two-finger gestures go in through the emulator console (`adb emu event send`) to the emulator's multi-touch screen;
rotation through the emulator console's accelerometer."""
import http.server
import re
import socketserver
import threading
import time

COLS, ROWS = 10, 16
TARGET = 10 * COLS + 6  # row 10, column 6: off centre, so a fit mapping would land on another cell
PAGE = """<!doctype html><html><head><meta name=viewport content="width=device-width,initial-scale=1">
<style>html,body{margin:0;height:100%%;background:#111;overflow:hidden}
#g{display:grid;grid-template-columns:repeat(%(cols)d,1fr);grid-template-rows:repeat(%(rows)d,1fr);width:100vw;height:100vh}
#g div{border:1px solid #222;background:#3a3a3a}#g div:nth-child(odd){background:#2c2c2c}#g div.t{background:#ff00ff}</style></head>
<body><div id=g></div><script>
var g=document.getElementById('g');
for(var i=0;i<%(n)d;i++){var d=document.createElement('div');d.dataset.i=i;if(i==%(t)d)d.className='t';g.appendChild(d);}
g.addEventListener('click',function(e){var i=e.target.dataset.i;if(i!==undefined)fetch('/hit/'+i);});
function vp(){fetch('/vp/'+innerWidth+'x'+innerHeight);}vp();addEventListener('resize',vp);
</script></body></html>""" % {"cols": COLS, "rows": ROWS, "n": COLS * ROWS, "t": TARGET}



class TestPage:
    """The test page and its request log, on 127.0.0.1 (the headless Brave runs on this laptop)."""

    def __init__(self):
        self.log = []
        page = self

        class Handler(http.server.BaseHTTPRequestHandler):
            def do_GET(self):
                page.log.append((time.time(), self.path))
                body = PAGE.encode() if self.path.startswith("/zoom") else b"ok"
                self.send_response(200)
                self.send_header("Content-Type", "text/html" if self.path.startswith("/zoom") else "text/plain")
                self.send_header("Cache-Control", "no-store")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def log_message(self, *a):
                pass

        class Server(socketserver.ThreadingMixIn, http.server.HTTPServer):
            daemon_threads = True

        self.httpd = Server(("127.0.0.1", 0), Handler)
        self.port = self.httpd.server_address[1]
        threading.Thread(target=self.httpd.serve_forever, daemon=True).start()

    def url(self):
        return f"http://127.0.0.1:{self.port}/zoom"

    def mark(self):
        return len(self.log)

    def hits(self, since):
        return [int(p.split("/")[2]) for _, p in self.log[since:] if p.startswith("/hit/")]

    def viewports(self, since):
        out = []
        for _, p in self.log[since:]:
            m = re.match(r"/vp/(\d+)x(\d+)", p)
            if m:
                out.append((int(m.group(1)), int(m.group(2))))
        return out

    def close(self):
        self.httpd.shutdown()
        self.httpd.server_close()


class Touch:
    """Multi-touch on the emulator's touchscreen through the emulator console (portrait only: raw axes are the natural ones)."""

    def __init__(self, d):
        self.d = d
        out = d.sh("getevent -p")
        dev, info, found = None, {}, None
        for line in out.splitlines():
            m = re.match(r"add device \d+: (\S+)", line)
            if m:
                if dev and "x" in info and "y" in info and found is None:
                    found = (dev, dict(info))
                dev, info = m.group(1), {}
                continue
            m = re.search(r"\b(0035|0036|003a|0030)\s*:\s*value -?\d+, min (-?\d+), max (\d+)", line)
            if m and dev:
                info[{"0035": "x", "0036": "y", "003a": "p", "0030": "m"}[m.group(1)]] = int(m.group(3))
        if dev and "x" in info and "y" in info and found is None:
            found = (dev, dict(info))
        if not found:
            raise AssertionError("no multi-touch screen in getevent -p")
        self.dev, self.info = found
        size = re.search(r"(\d+)x(\d+)", d.sh("wm size"))
        self.w, self.h = int(size.group(1)), int(size.group(2))
        self.track = 100

    def _raw(self, x, y):
        return round(x * self.info["x"] / (self.w - 1)), round(y * self.info["y"] / (self.h - 1))

    def _send(self, events):
        """One batch of input events through the emulator console (`adb emu event send`): the shell
        user may not write /dev/input on a Google APIs image (SELinux), the console may."""
        out = self.d.run("emu", "event", "send", *events, timeout=20) or ""
        if "KO" in out:
            raise AssertionError(f"emulator console refused the touch events: {out.strip()[:160]}")

    def _down(self, i, x, y):
        self.track += 1
        rx, ry = self._raw(x, y)
        ev = [f"EV_ABS:ABS_MT_SLOT:{i}", f"EV_ABS:ABS_MT_TRACKING_ID:{self.track}"]
        if "p" in self.info:
            ev.append(f"EV_ABS:ABS_MT_PRESSURE:{max(1, self.info['p'] // 2)}")
        return ev + [f"EV_ABS:ABS_MT_POSITION_X:{rx}", f"EV_ABS:ABS_MT_POSITION_Y:{ry}"]

    def _move(self, i, x, y):
        rx, ry = self._raw(x, y)
        return [f"EV_ABS:ABS_MT_SLOT:{i}", f"EV_ABS:ABS_MT_POSITION_X:{rx}", f"EV_ABS:ABS_MT_POSITION_Y:{ry}"]

    def _up(self, fingers):
        ev = []
        for i in range(fingers):
            ev += [f"EV_ABS:ABS_MT_SLOT:{i}", "EV_ABS:ABS_MT_TRACKING_ID:-1"]
        return ev + ["EV_KEY:BTN_TOUCH:0", "EV_SYN:0:0"]

    def gesture(self, paths, ms=450, hold=0.0):
        """paths: one list of (x, y) screen points per finger, all the same length (first = down, last = up)."""
        steps = len(paths[0])
        every = ms / 1000 / max(1, steps - 1)
        for step in range(steps):
            t0 = time.monotonic()
            ev = []
            for i, path in enumerate(paths):
                ev += self._down(i, *path[step]) if step == 0 else self._move(i, *path[step])
            if step == 0:
                ev.append("EV_KEY:BTN_TOUCH:1")
            self._send(ev + ["EV_SYN:0:0"])
            if step == 0 and hold:
                time.sleep(hold)
            elif step < steps - 1:
                time.sleep(max(0.0, every - (time.monotonic() - t0)))
        self._send(self._up(len(paths)))

    def pinch(self, cx, cy, start, end, steps=14, ms=600):
        """Two fingers on a horizontal line through (cx, cy), spreading from `start` to `end` px apart."""
        a, b = [], []
        for k in range(steps):
            half = (start + (end - start) * k / (steps - 1)) / 2
            a.append((cx - half, cy))
            b.append((cx + half, cy))
        self.gesture([a, b], ms)

    def two_finger_pan(self, cx, cy, dx, dy, gap=220, steps=12, ms=500):
        a, b = [], []
        for k in range(steps):
            f = k / (steps - 1)
            a.append((cx - gap / 2 + dx * f, cy + dy * f))
            b.append((cx + gap / 2 + dx * f, cy + dy * f))
        self.gesture([a, b], ms)

    def tap(self, x, y):
        self._send(self._down(0, x, y) + ["EV_KEY:BTN_TOUCH:1", "EV_SYN:0:0"])
        time.sleep(0.04)
        self._send(self._up(1))

    def double_tap(self, x, y):
        """Two quick taps, each down and up in one console batch, ~120 ms apart: well inside 320 ms."""
        for k in range(2):
            self._send(self._down(0, x, y) + ["EV_KEY:BTN_TOUCH:1", "EV_SYN:0:0"] + self._up(1))
            if k == 0:
                time.sleep(0.12)


def magenta(d, path=None):
    """The magenta target's box on screen from a raw screencap: (left, top, right, bottom, screen_w, screen_h) or None."""
    data = d.run("exec-out", "screencap", text=False)
    w = int.from_bytes(data[0:4], "little")
    h = int.from_bytes(data[4:8], "little")
    head = len(data) - w * h * 4
    if w <= 0 or h <= 0 or head not in (12, 16):
        raise AssertionError(f"raw screencap: unexpected size {len(data)} for {w}x{h}")
    if path:
        try:
            d.shot(path)
        except Exception:
            pass
    step = 2
    l = t = 10 ** 9
    r = b = -1
    row_bytes = w * 4
    for y in range(0, h, step):
        base = head + y * row_bytes
        row = data[base:base + row_bytes]
        for x in range(0, w, step):
            i = x * 4
            if row[i] > 190 and row[i + 1] < 80 and row[i + 2] > 190:
                if x < l:
                    l = x
                if x > r:
                    r = x
                if y < t:
                    t = y
                if y > b:
                    b = y
    if r < 0:
        return None
    return (l, t, r, b, w, h)


def size(box):
    return (box[2] - box[0], box[3] - box[1])


def centre(box):
    return ((box[0] + box[2]) / 2, (box[1] + box[3]) / 2)


class ComputerZoom:
    def __init__(self, run):
        self.r = run
        self.d = run.d
        self.page = None
        self.proof = []

    def note(self, m):
        self.proof.append(m)
        self.r.note(f"f15: {m}")

    def emu(self, *args):
        return self.d.run("emu", *args, timeout=20)

    def rotation(self):
        out = self.d.sh("dumpsys window displays | grep -m1 -E 'mCurrentRotation|mRotation='")
        m = re.search(r"(?:mCurrentRotation=|mRotation=)(?:ROTATION_)?(\d+)", out)
        if not m:
            return None
        v = int(m.group(1))
        return {0: 0, 90: 1, 180: 2, 270: 3}.get(v, v)

    def turn(self, landscape):
        """Tilt the emulator: gravity along x is landscape, along y is portrait."""
        self.emu("sensor", "set", "acceleration", "9.81:0:0" if landscape else "0:9.81:0")
        want = (1, 3) if landscape else (0,)
        end = time.time() + 8
        while time.time() < end:
            if self.rotation() in want:
                time.sleep(1.2)
                return True
            time.sleep(0.4)
        return False

    def wait_desc(self, pat, timeout=15):
        return self.d.wait(lambda s: next((x for x in s.find(desc=pat) if x.clickable), None), timeout)

    def tap_desc(self, pat, timeout=15):
        s, n = self.wait_desc(pat, timeout)
        if not n:
            raise AssertionError(f"no {pat!r} on screen")
        self.d.tap(n)
        return n

    def chip(self, s=None):
        s = s or self.d.dump()
        # visible=False: the dump keeps portrait bounds, so in landscape the chip sits past x 1080.
        return next((x for x in s.find(desc=r"Zoomed .*, fit to screen", visible=False)
                     if x.clickable and x.box[2] > x.box[0] and x.box[3] > x.box[1]), None)

    def wait_box(self, name, pred=lambda b: True, timeout=8):
        end = time.time() + timeout
        box = None
        while time.time() < end:
            box = magenta(self.d)
            if box and pred(box):
                break
            time.sleep(0.4)
        magenta(self.d, f"{self.r.ev}/shots/f15-{name}.png")
        if not box:
            raise AssertionError(f"{name}: the magenta target is not on screen")
        return box

    def run(self):
        self.page = TestPage()
        try:
            return self._run()
        finally:
            try:
                self.turn(False)
            except Exception:
                pass
            try:
                self.leave()
            except Exception as e:
                self.r.note(f"f15: cleanup: {type(e).__name__}: {str(e)[:100]}")
            self.page.close()

    def leave(self):
        s = self.d.dump()
        n = next((x for x in s.find(desc="Hand back") if x.clickable), None)
        if n:
            self.d.tap(n)
            time.sleep(1.5)
            s = self.d.dump()
        n = next((x for x in s.find(desc="Exit full screen") if x.clickable), None)
        if n:
            self.d.tap(n)
            time.sleep(1.0)

    def _run(self):
        touch = Touch(self.d)
        self.note(f"touchscreen {touch.dev} axes {touch.info}, screen {touch.w}x{touch.h}")
        self._watch(touch)
        self._control(touch)
        return "PASS", "; ".join(self.proof[1:])

    def browser_source(self):
        r, d = self.r, self.d
        r.tab("Computer")
        s, seg = d.wait(lambda s: next((x for x in s.find(text="Browser")), None), 15)
        if not seg:
            raise AssertionError("Computer tab: no Browser source")
        d.tap(seg)
        time.sleep(1.0)

    def _watch(self, touch):
        """Watching: a bot's page, zoomed and panned on the phone only."""
        r, d = self.r, self.d
        # Watching shows the page a bot has open: Developer (the fake bot) opens the test page in
        # the throwaway server's shared browser through its preview_open tool.
        mark = self.page.mark()
        r.open_bot("Developer")
        r.say("Developer", 'MCPONCE preview_open {"url":"%s"}' % self.page.url())
        end = time.time() + 30
        while time.time() < end and not self.page.viewports(mark):
            time.sleep(0.5)
        if not self.page.viewports(mark):
            raise AssertionError("watch: the bot's preview_open did not load the test page")
        self.note(f"watch: Developer opened the test page, viewport {self.page.viewports(mark)[-1]}")
        r.reset()
        self.browser_source()
        s, stage = d.wait(lambda s: next((x for x in s.find(desc="Open browser full screen")
                                         if x.clickable and x.box[3] - x.box[1] > 400), None), 20)
        if not stage:
            raise AssertionError("watch: no inline picture to open full screen")
        d.tap(stage)
        s, take = d.wait(lambda s: s.first(desc="Exit full screen") and next((x for x in s.find(desc="Take control") if x.clickable), None), 15)
        if not take:
            raise AssertionError("watch: full screen did not open with Take control in its bar")
        time.sleep(1.5)
        w0 = self.wait_box("watch-fit")
        self.note(f"watch, fit: target {size(w0)} px at {centre(w0)}")
        mark = self.page.mark()

        # Watch: double tap zooms 2.5x at the point; nothing reaches the page.
        wx, wy = centre(w0)
        touch.double_tap(wx, wy)
        time.sleep(1.0)
        w1 = self.wait_box("watch-double-tap", lambda b: size(b)[0] > size(w0)[0] * 2)
        r1 = size(w1)[0] / max(1, size(w0)[0])
        c = self.chip()
        if not 2.1 <= r1 <= 2.9 or not c or "2.5" not in c.desc:
            raise AssertionError(f"watch double tap: target {size(w0)[0]} -> {size(w1)[0]} ({r1:.2f}x), Fit button {c.desc if c else None!r}")
        self.note(f"watch double tap: {r1:.2f}x, Fit button {c.desc!r}, target now at {centre(w1)}")

        # Watch: one-finger drag pans while zoomed.
        x0, y0 = centre(w1)
        d.swipe(int(x0), int(y0), int(x0) - 200, int(y0) - 150, 500)
        time.sleep(0.8)
        w2 = self.wait_box("watch-panned")
        moved = (centre(w2)[0] - x0, centre(w2)[1] - y0)
        # The bot's page is wider than tall: zoomed 2.5x it can still fit the screen's height, where it
        # stays centred (the clamp), so only the horizontal move is required.
        if moved[0] > -80:
            raise AssertionError(f"watch one-finger pan did not move the picture: {moved}")
        self.note(f"watch one-finger pan (-200, -150): target moved ({moved[0]:.0f}, {moved[1]:.0f})")

        # Watch: double tap again goes back to fit.
        touch.double_tap(540, 1100)
        time.sleep(1.0)
        w3 = self.wait_box("watch-double-tap-fit", lambda b: abs(size(b)[0] - size(w0)[0]) <= 8)
        if abs(size(w3)[0] - size(w0)[0]) > 8 or self.chip():
            raise AssertionError(f"second double tap did not return to fit: {size(w3)[0]} vs {size(w0)[0]}")
        self.note(f"watch double tap again: back to fit ({size(w3)[0]} px)")

        # Watch: pinch, then turn to landscape zoomed, then Exit while still held sideways.
        touch.pinch(wx, wy, 160, 420)
        time.sleep(1.0)
        w4 = self.wait_box("watch-pinched", lambda b: size(b)[0] > size(w0)[0] * 1.6)
        r4 = size(w4)[0] / max(1, size(w0)[0])
        if r4 < 1.6:
            raise AssertionError(f"watch pinch did not zoom: {r4:.2f}x")
        hits = self.page.hits(mark)
        if hits:
            raise AssertionError(f"watching clicked the page: {hits}")
        self.note(f"watch pinch: {r4:.2f}x; no page click in watch mode")
        if not self.turn(True):
            raise AssertionError("watch: did not turn to landscape")
        wl = self.wait_box("watch-landscape-zoomed", lambda b: b[4] > b[5])
        c = self.chip()
        self.note(f"watch landscape, zoomed: screen {wl[4]}x{wl[5]}, target {size(wl)} at {centre(wl)}, Fit button {c.desc if c else None!r}")
        if not c:
            raise AssertionError("landscape lost the zoom (no Fit button)")
        self.tap_desc("Exit full screen", 10)
        time.sleep(1.5)
        rot = self.rotation()
        r.shot("f15-exit-portrait")
        if rot != 0:
            raise AssertionError(f"Exit while the phone is sideways left the app in rotation {rot}, not portrait")
        self.note("Exit while held sideways: the app is back in portrait (rotation 0)")
        self.turn(False)

    def _control(self, touch):
        """Take control: two fingers zoom and pan, one finger still clicks the page where it lands."""
        r, d = self.r, self.d
        self.browser_source()
        # Take control starts the throwaway server's headless Brave (inline placeholder or the toolbar).
        self.tap_desc(r"Take control", 20)
        s, back = d.wait(lambda s: next((x for x in s.find(desc="Hand back") if x.clickable), None), 45)
        if not back:
            r.shot("f15-no-control")
            raise AssertionError("Take control on the browser did not give control (no Hand back)")
        # In control the stage grows and the toolbar (with its full-screen button) sits below the
        # fold: scroll the page by swiping on the header, never on the live stage.
        # Take control usually opens full screen by itself.
        full = None
        opened = False
        for _ in range(4):
            s = d.dump()
            if s.first(desc="Exit full screen"):
                opened = True
                break
            full = next((x for x in s.find(desc="Open browser full screen")
                         if x.clickable and x.box[3] - x.box[1] < 300 and x.box[3] <= s.height * 0.88), None)
            if full:
                break
            head = s.first(text=r"Pinned to the browser.*|Following the bot.*") or s.first(text="Computer")
            y = head.center[1] if head else 300
            d.swipe(540, y, 540, max(60, y - 600), 400)
            time.sleep(0.8)
        if not opened:
            if not full:
                r.shot("f15-no-fullscreen-button")
                raise AssertionError("control: no full-screen button in the browser toolbar")
            d.tap(full)
        # The bot's tab with the test page is now ours and control re-sends the phone's viewport;
        # Reload draws the page fresh at it. Only when no portrait viewport arrives type the address.
        time.sleep(1.5)
        mark = self.page.mark()
        reload = next((x for x in d.dump().find(desc="Reload") if x.clickable), None)
        if reload:
            d.tap(reload)
        end = time.time() + 15
        while time.time() < end and not any(h > w for w, h in self.page.viewports(mark)):
            time.sleep(0.5)
        if not any(h > w for w, h in self.page.viewports(mark)):
            # The full-screen toolbar's address box: the only EditText near the top (the live view's hidden field is 1 px).
            s, field = d.wait(lambda s: next((x for x in s.nodes if x.cls.endswith("EditText") and x.box[2] - x.box[0] > 100 and x.box[1] < 600), None), 15)
            if not field:
                raise AssertionError("full screen: no address field in control")
            mark = self.page.mark()
            d.tap(field)
            time.sleep(0.5)
            d.sh("input keycombination KEYCODE_CTRL_LEFT KEYCODE_A")
            d.key(67)
            # Its own address (the bot's tab already shows /zoom; the same address may not reload).
            d.type(self.page.url() + "?control")
            d.key(66)
            end = time.time() + 30
            while time.time() < end and not self.page.viewports(mark):
                time.sleep(0.5)
            if not self.page.viewports(mark):
                r.shot("f15-control-no-load")
                raise AssertionError(f"the test page did not load in the shared browser ({self.page.url()}?control)")
        time.sleep(1.0)
        # Hide the phone keyboard if the address field still has it (Back only hides it then;
        # with the keyboard down Back would close full screen).
        if "mInputShown=true" in (d.sh("dumpsys input_method | grep -m1 mInputShown") or ""):
            d.key(4)
        time.sleep(1.5)
        if not d.dump().first(desc="Exit full screen"):
            raise AssertionError("full screen closed while loading the test page")
        fit = self.wait_box("control-fit")
        portrait_vp = self.page.viewports(mark)[-1]
        self.note(f"control, fit: target {size(fit)} px at {centre(fit)}, page viewport {portrait_vp}")

        # Take control, two-finger pinch: the picture zooms, nothing reaches the page.
        tx, ty = centre(fit)
        cx, cy = tx - 70, ty - 70
        mark = self.page.mark()
        touch.pinch(cx, cy, 180, 450)
        time.sleep(1.0)
        z = self.wait_box("control-pinched", lambda b: size(b)[0] > size(fit)[0] * 1.6)
        ratio = size(z)[0] / max(1, size(fit)[0])
        hits = self.page.hits(mark)
        if ratio < 1.6:
            raise AssertionError(f"control pinch did not zoom: target width {size(fit)[0]} -> {size(z)[0]}")
        if hits:
            raise AssertionError(f"a two-finger pinch clicked the page: hits {hits}")
        c = self.chip()
        self.note(f"control pinch: target {size(fit)[0]} -> {size(z)[0]} px ({ratio:.2f}x), no page click, Fit button {c.desc if c else None!r}")
        if not c:
            raise AssertionError("no Fit button while zoomed in control")

        # One-finger tap on the zoomed target lands on that cell on the page (the zoom is inverted).
        zx, zy = centre(z)
        mark = self.page.mark()
        d.tap_xy(int(zx), int(zy))
        end = time.time() + 8
        while time.time() < end and not self.page.hits(mark):
            time.sleep(0.3)
        hits = self.page.hits(mark)
        if hits != [TARGET]:
            raise AssertionError(f"tap on the zoomed target at ({zx:.0f}, {zy:.0f}) hit cells {hits}, wanted [{TARGET}]")
        self.note(f"control tap at ({zx:.0f}, {zy:.0f}) while zoomed {ratio:.2f}x hit cell {hits[0]} (the target)")

        # Two-finger pan moves the zoomed picture; no click.
        mark = self.page.mark()
        touch.two_finger_pan(540, ty, -160, -120)
        time.sleep(0.8)
        p = self.wait_box("control-panned")
        moved = (centre(p)[0] - zx, centre(p)[1] - zy)
        if self.page.hits(mark):
            raise AssertionError(f"a two-finger pan clicked the page: {self.page.hits(mark)}")
        if moved[0] > -60 or moved[1] > -40:
            raise AssertionError(f"two-finger pan did not move the picture: target moved {moved}")
        self.note(f"control two-finger pan (-160, -120): target moved ({moved[0]:.0f}, {moved[1]:.0f}), no page click")

        # Fit button: back to fit.
        self.d.tap(self.chip())
        time.sleep(0.8)
        back = self.wait_box("control-fit-again", lambda b: abs(size(b)[0] - size(fit)[0]) <= 8)
        if abs(size(back)[0] - size(fit)[0]) > 8 or self.chip():
            raise AssertionError(f"Fit did not return to fit: width {size(back)[0]} vs {size(fit)[0]}")
        self.note(f"Fit button: target back to {size(back)[0]} px, button gone")

        # Landscape in control: the view fills the wider screen and the browser viewport is re-sent.
        mark = self.page.mark()
        if not self.turn(True):
            raise AssertionError(f"the full-screen view did not turn to landscape (rotation {self.rotation()})")
        end = time.time() + 10
        while time.time() < end and not any(w > h for w, h in self.page.viewports(mark)):
            time.sleep(0.5)
        vps = self.page.viewports(mark)
        land = self.wait_box("control-landscape", lambda b: b[4] > b[5])
        if not any(w > h for w, h in vps):
            raise AssertionError(f"landscape in control: no landscape viewport re-sent (got {vps})")
        # The dump keeps portrait bounds: Hand back sits past x 1080 in landscape, so look unfiltered.
        s, bar = d.wait(lambda s: bool(s.find(desc="Exit full screen", visible=False)) and bool(s.find(desc="Hand back", visible=False)), 6)
        self.note(f"landscape (rotation {self.rotation()}): screen {land[4]}x{land[5]}, viewport re-sent {vps[-1]}, Exit and Hand back on screen {bar}")
        if not bar:
            raise AssertionError("landscape: the bar with Exit and Hand back is not reachable")
        mark = self.page.mark()
        if not self.turn(False):
            raise AssertionError("did not turn back to portrait")
        end = time.time() + 10
        while time.time() < end and not any(h > w for w, h in self.page.viewports(mark)):
            time.sleep(0.5)
        self.note(f"portrait again: viewport {self.page.viewports(mark)[-1:] or 'not re-sent'}")

        self.tap_desc("Hand back", 10)
        time.sleep(1.5)

