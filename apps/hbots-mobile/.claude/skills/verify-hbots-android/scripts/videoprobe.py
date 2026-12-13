"""video probe (1.67.95): does a video a bot links play in the phone's file preview, and seek?

Run through verify.sh with VERIFY_PROBE=video. After the usual setup (pairing) it:
  1. copies the clip (VERIFY_VIDEO_FILE, default the closecall replay from the linecall QA folder)
     into the evidence folder, so the throwaway server reads it from a path outside the checkout;
  2. sends `VIDEOLINK <path>` to the Developer bot; the fake CLI answers with a markdown link to it;
  3. checks the chat draws a play card ("Play video <name>") and no file chip, then taps it;
  4. waits for the player's own controls (Media3 PlayerView inside expo-video's VideoView), taps
     Play, and reads the position text until it has moved (the clip is short);
  5. pauses, drags along the seek bar to 25% or 85% (whichever is further from the thumb) and
     reads the position again: it must have jumped there;
  6. taps the mute switch once and checks it reads Muted: the first JS tap after a native
     scrub, which expo-video lost before patches/expo-video@57.0.5.patch.
A screenshot follows each step. It fails on "Can't play this video" or "Couldn't load the video".
Writes <evidence>/video-play.json and raises on a failed step.
"""
import json
import os
import re
import shutil
import time

BOT = os.environ.get("VERIFY_VIDEO_BOT", "Developer")
CLIP = os.environ.get(
    "VERIFY_VIDEO_FILE",
    "/home/harout/Claude/AI/dev-team/qa/linecall-closecall3d/closecall-in-near-baseline.mp4",
)
FAILED = r"(Can't play this video|Couldn't load the video)"


def seconds(text):
    """'0:05' or '00:05' or '1:02:03' -> seconds; None for anything else."""
    m = re.fullmatch(r"(?:(\d+):)?(\d+):(\d\d)", (text or "").strip())
    if not m:
        return None
    h, mnt, s = m.groups()
    return int(h or 0) * 3600 + int(mnt) * 60 + int(s)


class VideoPlay:
    def __init__(self, r):
        self.r, self.d = r, r.d
        self.out = {"clip": os.path.basename(CLIP), "steps": []}

    def step(self, name, **data):
        self.out["steps"].append({"step": name, "t": round(time.time(), 1), **data})
        self.r.note(f"video: {name} {json.dumps(data)}")
        self.r.shot(f"video-{len(self.out['steps']):02d}-{name}")

    def check_not_failed(self, s, where):
        bad = s.first(text=FAILED)
        if bad:
            self.r.shot(f"video-failed-{where}")
            raise AssertionError(f"{where}: the sheet says {bad.text!r}")

    def controls(self, timeout=8.0):
        """The player's controls, shown: tap the picture once if they are hidden."""
        s = self.d.dump()
        if s.first(rid=r".*:id/exo_play_pause"):
            return s
        box = self.video_box(s)
        self.d.tap_xy(*box.center)
        s, node = self.d.wait(lambda s: s.first(rid=r".*:id/exo_play_pause"), timeout)
        if not node:
            raise AssertionError("the player's controls never showed")
        return s

    def video_box(self, s):
        node = s.first(desc=r"Video .*") or s.first(rid=r".*:id/player_view")
        if not node:
            raise AssertionError("no video view on screen")
        return node

    def position(self, s):
        node = s.first(rid=r".*:id/exo_position")
        return seconds(node.text) if node else None

    def duration(self, s):
        node = s.first(rid=r".*:id/exo_duration")
        return seconds(node.text) if node else None

    def run(self):
        self.out["result"] = "FAIL"
        try:
            self.play()
            self.out["result"] = "PASS"
            self.r.note("video: PASS, the linked clip played, seeked and muted")
        finally:
            json.dump(self.out, open(f"{self.r.ev}/video-play.json", "w"), indent=1)

    def play(self):
        name = os.path.basename(CLIP)
        target = os.path.join(self.r.ev, name)
        shutil.copyfile(CLIP, target)
        self.out["path"] = target
        self.out["bytes"] = os.path.getsize(target)

        self.r.open_bot(BOT)
        self.r.say(BOT, f"VIDEOLINK {target}", chunk=16, pause=0.4)
        time.sleep(1.0)
        self.r.dismiss()
        card_desc = rf"Play video {re.escape(name)}"
        s, card = self.d.wait(lambda s: s.first(desc=card_desc), 25)
        if not card:
            raise AssertionError(f"no play card for {name} in the chat")
        chip = s.first(desc=rf"Open {re.escape(name)}")
        self.step("card", card=card.box, fileChip=bool(chip))
        if chip:
            raise AssertionError("the video drew a file chip instead of a play card")

        self.d.tap(card)
        s, view = self.d.wait(lambda s: s.first(desc=r"Video .*") or s.first(text=FAILED), 20)
        if not view:
            raise AssertionError("the preview sheet never showed the player")
        self.check_not_failed(s, "open")
        # Nothing plays until Play is pressed: the controls show a Play button, not Pause.
        s = self.controls()
        play = s.first(rid=r".*:id/exo_play_pause")
        dur = self.duration(s)
        self.step("opened", playDesc=play.desc, duration=dur, position=self.position(s))
        if play.desc and not re.search(r"play", play.desc, re.I):
            raise AssertionError(f"the player started on its own (button reads {play.desc!r})")
        self.d.tap(play)
        # The clip is short: read the position as it plays and pause as soon as it has moved,
        # before it ends (an ended player's button replays from the start).
        played, deadline = None, time.time() + 8
        while time.time() < deadline:
            s = self.controls()
            self.check_not_failed(s, "play")
            played = self.position(s)
            if played is not None and played >= 1:
                break
            time.sleep(0.3)
        # Pause first: a dump and a screenshot each take seconds, and a 7 s clip ends meanwhile.
        button = s.first(rid=r".*:id/exo_play_pause")
        paused = False
        if played is not None and played >= 1 and button is not None and re.search(r"pause", button.desc or "", re.I):
            self.d.tap(button)
            paused = True
            time.sleep(0.6)
        self.step("playing", position=played, duration=self.duration(s), pausedByProbe=paused)
        if played is None or played < 1:
            raise AssertionError(f"the position did not move after Play (reads {played})")

        # Seek: drag along the bar's drawn line (low in the view) towards the far end from where
        # the thumb is now. Every x stays inside the bar: a drag from the screen edge is the
        # system back gesture and closes the sheet.
        s = self.controls()
        bar = s.first(rid=r".*:id/exo_progress")
        if not bar:
            raise AssertionError("no seek bar in the player's controls")
        before = self.position(s)
        total = self.duration(s) or dur
        if not total:
            raise AssertionError("the player shows no duration")
        l, t, rgt, b = bar.box
        inside = lambda x: max(l + 8, min(rgt - 8, x))
        y = t + int((b - t) * 0.85)
        frac_from = min(1.0, (before or 0) / total)
        target = 0.25 if frac_from > 0.5 else 0.85
        x_from = inside(l + int((rgt - l) * frac_from))
        x_to = inside(l + int((rgt - l) * target))
        self.d.swipe(x_from, y, x_to, y, 500)
        time.sleep(1.0)
        s = self.controls()
        self.check_not_failed(s, "seek")
        seeked = self.position(s)
        want = target * total
        self.step("seeked", before=before, position=seeked, duration=total, target=round(want, 1), bar=bar.box, y=y)
        if seeked is None or abs(seeked - want) > 1.5 or seeked == before:
            raise AssertionError(f"the seek did not land near {want:.1f}s (position {seeked} of {total}, was {before})")

        # One plain tap on Mute, straight after the scrub. Before the expo-video patch
        # (patches/expo-video@57.0.5.patch) the seek bar's drag left JS a touch that never ended,
        # and this first tap was lost.
        s = self.d.dump()
        mute = s.first(desc=r"Mute") or s.first(text=r"Sound on")
        if not mute:
            raise AssertionError("no mute switch under the player")
        self.d.tap(mute)
        s, muted = self.d.wait(lambda s: s.first(text=r"Muted"), 6)
        self.step("muted", muted=bool(muted), node=mute.box)
        if not muted:
            raise AssertionError("one tap on the mute switch after the scrub did not change it to Muted")
