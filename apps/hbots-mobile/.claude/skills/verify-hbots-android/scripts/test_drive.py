"""Unit tests for the pure parts of drive.py. Run: python3 -I -m unittest scripts/test_drive.py (from the skill folder). No device needed."""
import os
import re
import sys
import tempfile
import types
import unittest
import unittest.mock

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import drive  # noqa: E402
from ui import Node, Screen  # noqa: E402
import xml.etree.ElementTree as ET  # noqa: E402


def screen(*items):
    """items: (text, desc, clickable). Each node is drawn inside the 1080x2355 screen."""
    nodes = [Node(ET.fromstring(f'<node text="{t}" content-desc="{d}" resource-id="" class="android.widget.TextView" clickable="{str(c).lower()}" enabled="true" bounds="[10,{100 + 100 * i}][500,{180 + 100 * i}]"/>')) for i, (t, d, c) in enumerate(items)]
    return Screen(nodes, 1080, 2355)


class PromptText(unittest.TestCase):
    def test_plain(self):
        self.assertEqual(drive.prompt_text('2026 1 prompt "SLOW6"'), "SLOW6")

    def test_substring_is_not_equal(self):
        self.assertNotEqual(drive.prompt_text('2026 1 prompt "PLANTDRASLOW6FT"'), "SLOW6")

    def test_reply_quote_and_photos_taken_off(self):
        line = r'x prompt "   PHOTOS3\n\n[Attached image \"16.png\" is saved at: /a/b.png]\n\n[Attached image \"17.png\" is saved at: /a/c.png]"'
        self.assertEqual(drive.prompt_text(line), "PHOTOS3")
        self.assertEqual(drive.prompt_text(r'x prompt "[Replying to my earlier message: \"LPRESS\"]\n\nLPQ"'), "LPQ")

    def test_server_context_ahead_of_the_owner_text_taken_off(self):
        known = r'Known facts (from memory), added by the app.\n- [rule] Say \"hi\".'
        self.assertEqual(drive.prompt_text(f'x prompt "{known}\\n\\nUser message:\\nSLOW6"'), "SLOW6")
        self.assertEqual(drive.prompt_text(f'x prompt "{known}\\n\\nOpen projects in this chat: none\\n\\nUser message:\\n[The owner picked skills.]\\n\\nSKILLTEST"'), "[The owner picked skills.]\n\nSKILLTEST")
        self.assertEqual(drive.prompt_text(f'x prompt "{known}\\n\\nUser message:\\n' + r'[Replying to my earlier message: \"LPRESS\"]\n\nLPQ"'), "LPQ")
        self.assertNotEqual(drive.prompt_text(f'x prompt "{known}\\n\\nUser message:\\nSLOW6 and more"'), "SLOW6")
        self.assertNotEqual(drive.prompt_text(r'x prompt "Known facts SLOW6"'), "SLOW6")

    def test_other_lines(self):
        self.assertIsNone(drive.prompt_text("x fakeok handles prompt"))


class OfflineText(unittest.TestCase):
    def test_banner_strings_from_offlineBanner_ts(self):
        for t in ("Laptop offline", "Laptop offline · last contact 5m ago", "Reconnecting to your laptop…", "Messages you send will go out when it reconnects.",
                  "1 message is waiting to send. It goes out when it reconnects.", "3 messages are waiting to send. They go out when it reconnects."):
            self.assertTrue(re.fullmatch(drive.OFFLINE_TEXT, t), t)

    def test_composer_line_matches_by_its_start_for_either_copy(self):
        for t in ("Offline. Your draft is saved and sends when the laptop is back.", "Offline. Messages you send now go out when the laptop is back."):
            self.assertTrue(re.fullmatch(drive.OFFLINE_TEXT, t), t)

    def test_online_texts_are_not_offline(self):
        for t in ("Chats", "Idle · Sonnet 5.5", "Not sent", "Message Developer…", "Laptop", "Offline mode off"):
            self.assertFalse(re.fullmatch(drive.OFFLINE_TEXT, t), t)

    def test_send_desc(self):
        self.assertTrue(re.fullmatch(drive.SEND_DESC, "Send"))
        self.assertTrue(re.fullmatch(drive.SEND_DESC, "Send, waits here until your laptop reconnects"))
        self.assertFalse(re.fullmatch(drive.SEND_DESC, "Sending photos"))


class LinkProblem(unittest.TestCase):
    def run_with(self, log_lines, scr):
        scratch = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", ".scratch")
        os.makedirs(scratch, exist_ok=True)
        td = tempfile.TemporaryDirectory(dir=scratch)
        self.addCleanup(td.cleanup)
        tmp = td.name
        log = os.path.join(tmp, "tunnel.log")
        with open(log, "w") as f:
            f.write("2026 INF started\n")
        a = types.SimpleNamespace(evidence=tmp, adb="adb", srv=tmp, tunnel_log=log, tunnel_unit="", link_host="https://x.invalid", only="")
        os.environ["VERIFY_STDOUT_TEED"] = "1"
        r = drive.Run(a)
        with open(log, "a") as f:
            f.write("".join(l + "\n" for l in log_lines))
        r.public_url_status = lambda: "200"
        r.d = types.SimpleNamespace(dump=lambda: scr)
        with unittest.mock.patch.object(drive.time, "sleep", lambda s: None):
            return r.link_problem(full=True)

    def test_serve_error_in_flow_is_link_lost(self):
        why = self.run_with(["2026 ERR Serve tunnel error error=\"accept stream listener error: ... no recent network activity\" connIndex=0",
                             "2026 INF Retrying connection in up to 2s connIndex=0"], screen(("Chats", "", False)))
        self.assertIn("dropped-tunnel", why)

    def test_retry_line_alone_at_info_level(self):
        self.assertIn("dropped-tunnel", self.run_with(["2026 INF Retrying connection in up to 2s"], screen()))

    def test_not_sent_with_offline_banner(self):
        why = self.run_with([], screen(("Not sent", "", False), ("Laptop offline", "", False)))
        self.assertIn("Not sent", why)

    def test_not_sent_with_the_composer_offline_line_in_a_chat(self):
        why = self.run_with([], screen(("Not sent", "", False), ("Offline. Messages you send now go out when the laptop is back.", "", False)))
        self.assertIn("Not sent", why)

    def test_not_sent_alone_is_a_failure(self):
        self.assertIsNone(self.run_with([], screen(("Not sent", "", False))))

    def test_real_failure_with_a_quiet_link_stays_a_failure(self):
        self.assertIsNone(self.run_with(["2026 INF Registered tunnel connection"], screen(("Chats", "", False))))

    def test_cancel_line_without_banner_is_not_a_link_loss(self):
        self.assertIsNone(self.run_with(["2026 ERR Request failed error=\"stream canceled\""], screen(("Chats", "", False))))

    def test_aborted_lines_with_banner(self):
        self.assertIn("aborted", self.run_with(["2026 ERR Request failed error=\"stream canceled\""], screen(("Reconnecting to your laptop…", "", False))))


class F10Overlap(unittest.TestCase):
    ORDER = [(f, str(f), None) for f in (1, 7, 9, 3, 2, "4s", 5, 4, 6, 8, 10, 11, 12, 13, 14)]
    START = ("10t", "start", None)

    def test_timeout_start_then_fillers_then_the_rest(self):
        got = [e[0] for e in drive.overlap_order(self.ORDER, self.START)]
        self.assertEqual(got, ["10t", 1, 7, 9, 3, 2, 11, 12, 13, "4s", 5, 4, 6, 8, 10, 14])

    def test_fillers_keep_out_of_the_pending_card(self):
        # 4 and 8 (Work tab needs-you bar), 5 (Tasks tab: no bot working), 6 (push in the background) and
        # 14 (Bots order) would see the pending approval; flow 10's own legs run after the decline.
        self.assertEqual(set(drive.F10_FILLERS) & {4, 5, 6, 8, 10, 14}, set())
        self.assertNotEqual(drive.F10_TIMEOUT_BOT, "Developer", "every Developer-chat flow is a filler")
        self.assertEqual(set(drive.F10_TYPICAL), set(drive.F10_FILLERS))
        self.assertLess(drive.F10_DECLINE_AT, 120, "a filler must end before the server's 2 minutes")

    def test_order_without_fillers(self):
        order = [e for e in self.ORDER if e[0] not in drive.F10_FILLERS]
        self.assertEqual(drive.overlap_order(order, self.START), [self.START] + order)


class F10DeclineTime(unittest.TestCase):
    ASK = '2026-11-23T19:36:20.584Z 759442 prompt "SAFETYQ"'
    DECLINE = ('2026-11-23T19:38:23.228Z 759442 safety answered {"subtype":"success","response":{"behavior":"deny",'
               '"message":"No one answered this approval within 2 minutes. Retry as a simpler command"}}')

    def test_time_is_the_log_time_not_when_the_screen_was_read(self):
        self.assertAlmostEqual(drive.decline_seconds([self.ASK, "x", self.DECLINE]), 122.644, places=2)

    def test_an_early_decline_is_seen(self):
        early = self.DECLINE.replace("19:38:23.228", "19:36:50.584")
        self.assertAlmostEqual(drive.decline_seconds([self.ASK, early]), 30.0, places=2)
        self.assertLess(drive.decline_seconds([self.ASK, early]), drive.F10_MIN_DECLINE)

    def test_the_prompt_of_the_same_cli_and_the_last_one_before_the_decline(self):
        other = '2026-11-23T19:38:00.000Z 762143 prompt "SAFETYQ"'
        user_deny = '2026-11-23T19:39:33.422Z 762143 safety answered {"response":{"behavior":"deny","message":"User declined tool execution."}}'
        self.assertAlmostEqual(drive.decline_seconds([self.ASK, other, self.DECLINE, user_deny]), 122.644, places=2)
        again = '2026-11-23T19:36:25.228Z 759442 prompt "SAFETYQ"'
        self.assertAlmostEqual(drive.decline_seconds(['2026-11-23T19:30:00.000Z 759442 prompt "SAFETYQ"', again, self.DECLINE]), 118.0, places=2)

    def test_none_without_both_lines(self):
        self.assertIsNone(drive.decline_seconds([self.ASK]))
        self.assertIsNone(drive.decline_seconds([self.DECLINE]))
        self.assertIsNone(drive.decline_seconds([]))


def chat(*rows, idle=True):
    """A chat screen. rows: (text, desc, clickable, top); each row is 60 px tall."""
    head = [("Idle · Sonnet 5.5 · M" if idle else "Working · Sonnet 5.5 · M", "", False, 290)]
    nodes = [Node(ET.fromstring(f'<node text="{t}" content-desc="{d}" resource-id="" class="android.view.View" clickable="{str(c).lower()}" enabled="true" bounds="[{48 if d != "Cancel reply" else 950},{y}][{900 if d != "Cancel reply" else 1020},{y + 60}]"/>')) for t, d, c, y in head + list(rows)]
    return Screen(nodes, 1080, 2355)


class FakePhone:
    """Plays a list of screens, one per dump (the last one stays), and hands out one after a press when `on_press` says so."""

    def __init__(self, *screens, on_press=None):
        self.screens, self.on_press, self.presses = list(screens), on_press, []

    def dump(self):
        return self.screens.pop(0) if len(self.screens) > 1 else self.screens[0]

    def wait(self, pred, timeout=15.0, every=0.35):
        for _ in range(12):
            s = self.dump()
            got = pred(s)
            if got:
                return s, got
        return s, None

    def swipe(self, x1, y1, x2, y2, ms=350):
        self.presses.append(y1)
        if self.on_press:
            self.screens = list(self.on_press(y1, len(self.presses)))

    def tap(self, node):
        self.presses.append(f"tap {node.label()}")
        if node.desc == "Reply":
            self.screens = [chat(("", "Cancel reply", True, 1700), ("Developer", "", False, 1700), ("Got it.", "", False, 1700))]


class LateRows(unittest.TestCase):
    """Rows that arrive below a message move it: a press must use the position it comes to rest at (flow 9, 1.68.22)."""

    def setUp(self):
        self.clock = 0.0
        for name, fn in (("time", lambda: self.clock), ("sleep", self.tick)):
            p = unittest.mock.patch.object(drive.time, name, fn)
            p.start()
            self.addCleanup(p.stop)

    def tick(self, secs):
        self.clock += secs

    def run_on(self, phone):
        r = drive.Run.__new__(drive.Run)
        r.d, r.notes = phone, []
        r.note = r.notes.append
        r.shot = lambda name: None
        return r

    answer = staticmethod(lambda y: ("Got it.", "", False, y))
    find = staticmethod(lambda s: s.first(text=r"Got it\."))
    menu = staticmethod(lambda: chat(("Copy text", "", False, 1500), ("", "Reply", True, 1300)))

    def press(self, phone):
        r = self.run_on(phone)
        why, _ = r.long_press_reply(self.find, "Developer", lambda t: t == "Got it.", "the bot reply")
        return why, r.notes

    def test_settled_waits_for_the_end_of_the_turn_and_for_a_still_row(self):
        phone = FakePhone(*[chat(self.answer(1900), idle=False)] * 9, chat(self.answer(1900)), chat(self.answer(1700)), chat(self.answer(1600)))
        s, node = self.run_on(phone).settled(self.find)
        self.assertEqual(node.box[1], 1600)

    def test_settled_gives_up_on_a_turn_that_never_ends(self):
        s, node = self.run_on(FakePhone(chat(self.answer(1900), idle=False))).settled(self.find)
        self.assertIsNone(node)

    def test_settled_leaves_the_turn_out_when_asked(self):
        s, node = self.run_on(FakePhone(chat(self.answer(1900), idle=False))).settled(self.find, idle=False)
        self.assertEqual(node.box[1], 1900)

    def test_the_press_lands_where_the_late_rows_left_the_message(self):
        phone = FakePhone(chat(self.answer(1900), idle=False), chat(self.answer(1900)), chat(self.answer(1670)), on_press=lambda y, n: [self.menu()])
        self.assertEqual(self.press(phone)[0], None)
        self.assertEqual(phone.presses[0], 1700)

    def test_a_message_that_moved_under_the_press_is_pressed_again(self):
        phone = FakePhone(chat(self.answer(1900)), on_press=lambda y, n: [self.menu()] if y == 1700 else [chat(self.answer(1670))])
        why, notes = self.press(phone)
        self.assertIsNone(why)
        self.assertEqual(phone.presses[:2], [1930, 1700])
        self.assertIn("moved from", notes[0])

    def test_a_message_that_kept_its_place_and_opened_no_menu_fails_after_one_press(self):
        phone = FakePhone(chat(self.answer(1900)))
        self.assertIn("opened no message menu", self.press(phone)[0])
        self.assertEqual(phone.presses, [1930])

    def test_a_reply_bar_that_quotes_another_message_fails(self):
        phone = FakePhone(chat(self.answer(1900)), on_press=lambda y, n: [self.menu()])
        r = self.run_on(phone)
        why, _ = r.long_press_reply(self.find, "Developer", lambda t: t == "Another answer.", "the bot reply")
        self.assertIn("does not quote the message", why)


class NewestAnswer(unittest.TestCase):
    old = (("LPQ", "", False, 500), ("", "You, LPRESS, LPQ", True, 480), ("Got it. old", "", False, 700))

    def test_an_answer_from_an_earlier_run_does_not_count(self):
        s = chat(*self.old, ("", "You, LPRESS, LPQ", True, 1200))
        self.assertIsNone(drive.answered(s, "LPQ", "Got it."))

    def test_the_newest_answer_is_taken(self):
        s = chat(*self.old, ("", "You, LPRESS, LPQ", True, 1200), ("Got it. new", "", False, 1500))
        self.assertEqual(drive.answered(s, "LPQ", "Got it.").text, "Got it. new")

    def test_a_quote_of_a_message_is_not_the_message(self):
        s = chat(("", "LPRESS", True, 400), ("", "You, LPRESS, LPQ", True, 1200))
        self.assertEqual([n.box[1] for n in drive.sent(s, "LPRESS")], [400])


class RetryVerdict(unittest.TestCase):
    def test_a_pass_on_the_second_try_is_marked_and_still_fails_the_run(self):
        verdict, reason = drive.retry_verdict("PASS", "ok", "no row", flaky_ok=False)
        self.assertEqual(verdict, "FAIL")
        self.assertTrue(reason.startswith("FLAKY: failed once (no row)"))

    def test_flaky_passes_only_when_allowed_and_keeps_the_mark(self):
        verdict, reason = drive.retry_verdict("PASS", "ok", "no row", flaky_ok=True)
        self.assertEqual(verdict, "PASS")
        self.assertTrue(reason.startswith("FLAKY"))

    def test_two_failures_stay_a_failure(self):
        for allowed in (False, True):
            verdict, reason = drive.retry_verdict("FAIL", "second", "first", flaky_ok=allowed)
            self.assertEqual(verdict, "FAIL")
            self.assertFalse(reason.startswith("FLAKY"))
            self.assertIn("first", reason)
            self.assertIn("second", reason)


if __name__ == "__main__":
    unittest.main()
