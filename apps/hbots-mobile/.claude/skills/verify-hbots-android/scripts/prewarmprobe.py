"""Prewarm probe (VERIFY_PROBE=prewarm): in a chat at rest, opening it starts no provider session, the first typed character opens exactly one
without a prompt or a run, and the send that follows uses that session. A Claude session starts its CLI process with the first send, not when it is
opened, so the CLI start is counted there. Reads the throwaway server's own database (read-only) and the fake CLI's log.
Fails the run when a step is not as described. Takes about 3 minutes: the server stops an idle session after about 2."""
import json
import re
import sqlite3
import time

from drive import prompt_text

BOT = "Developer"
STOP_WAIT = 300  # the idle limit is 2 minutes and the sweep runs once a minute
OPEN_ONLY = 15  # how long the open chat is watched before anything is typed
START = re.compile(r"Z \d+ start ")


class Prewarm:
    def __init__(self, run):
        self.r = run
        self.out = {}

    def rows(self, sql):
        con = sqlite3.connect(f"file:{self.r.a.srv}/userdata/statev2.sqlite?mode=ro", uri=True, timeout=10)
        try:
            return con.execute(sql, (BOT,)).fetchall()
        finally:
            con.close()

    def state(self):
        """(live sessions of the bot's chats, runs in them, CLI starts so far, prompts so far)"""
        chats = "(SELECT l.thread_id FROM personal_bot_threads l JOIN personal_bots b USING (bot_id) WHERE b.name = ?)"
        live = self.rows("SELECT provider_session_id FROM orchestration_v2_projection_provider_sessions WHERE status NOT IN ('stopped', 'error') AND "
                         f"provider_session_id IN (SELECT provider_session_id FROM orchestration_v2_projection_provider_threads WHERE thread_id IN {chats})")
        runs = self.rows(f"SELECT count(*) FROM orchestration_v2_projection_runs WHERE thread_id IN {chats}")[0][0]
        lines = self.r.fake_lines()
        return len(live), runs, sum(bool(START.search(l)) for l in lines), sum(prompt_text(l) is not None for l in lines)

    def step(self, name, ok, text):
        self.out[name] = {"ok": ok, "text": text}
        self.r.note(f"probe {name} {'PASS' if ok else 'FAIL'}: {text}")
        json.dump(self.out, open(f"{self.r.ev}/probe-prewarm.json", "w"), indent=1)
        if not ok:
            raise AssertionError(f"{name}: {text}")

    def until(self, test, seconds):
        t = time.time()
        while time.time() - t < seconds:
            s = self.state()
            if test(s):
                return s, round(time.time() - t, 1)
            time.sleep(0.25)
        return self.state(), None

    def run(self):
        r = self.r
        r.open_bot(BOT)
        r.say(BOT, "hello_prewarm")
        r.d.wait(lambda s: s.first(text=r"Got it\..*"), 20)
        r.leave_chat()
        s, secs = self.until(lambda s: s[0] == 0, STOP_WAIT)
        self.step("at-rest", secs is not None, f"live sessions {s[0]} after {secs} s idle, runs {s[1]}")
        rest = s
        r.open_bot(BOT)
        s, secs = self.until(lambda s: s[0] > 0 or s[2] > rest[2], OPEN_ONLY)
        r.shot("prewarm-open")
        self.step("open-only", secs is None, f"{OPEN_ONLY} s in the open chat: live sessions {s[0]}, new CLI starts {s[2] - rest[2]}")
        r.d.tap_xy(*r.h["field"])
        time.sleep(0.5)
        r.d.type("h")
        s, secs = self.until(lambda s: s[0] > 0, 20)
        r.shot("prewarm-typed")
        self.step("first-character", secs is not None, f"one character typed: live sessions {s[0]} after {secs} s")
        time.sleep(5)
        s = self.state()
        self.step("no-turn", s[0] == 1 and s[2] == rest[2] and s[1] == rest[1] and s[3] == rest[3],
                  f"5 s later: live sessions {s[0]}, new CLI starts {s[2] - rest[2]}, new runs {s[1] - rest[1]}, new prompts {s[3] - rest[3]}")
        before = len(r.fake_lines())
        r.d.type("i_prewarmed")
        r.d.key(111)
        time.sleep(0.4)
        r.d.tap_xy(*r.h["send"])
        line = None
        for _ in range(60):
            line = r.received(before, "hi_prewarmed")
            if line:
                break
            time.sleep(0.25)
        time.sleep(3)
        s = self.state()
        r.shot("prewarm-sent")
        self.step("send-reuses", line is not None and s[0] == 1 and s[1] == rest[1] + 1 and s[2] == rest[2] + 1,
                  f"the bot got the whole text: {line is not None}, live sessions {s[0]}, new runs {s[1] - rest[1]}, new CLI starts {s[2] - rest[2]}")
