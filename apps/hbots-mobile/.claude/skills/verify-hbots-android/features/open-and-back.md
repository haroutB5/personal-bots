# Open a chat from each tab and go back

Opening a chat from the Chats list and from a Work card, then pressing the system Back key, returns to the list. Visiting every tab leaves the app alive with no crash and no JavaScript error.

## Sub-features

- `open-chats` Chats list to `Researcher` and back. The chat shows its question `Ready to ship the release?`.
- `open-work` Work card `Open chat` to `Planner` and back. The chat shows its question `Which build should go out tonight?`.
- `back-then-tap` (1.67.75) Researcher open, then the system Back key and a tap on `Planner`'s row within 100 ms of the app getting Back, during the native slide and before onDismissed: Planner opens (on 06184f2feaf9 it never did).
- `tabs` Computer (the `Live` and `Stats` tabs) and Files (`No files yet` or a file name) open and close.
- `logcat-clean` no `FATAL EXCEPTION`, no JavaScript error, app pid alive.

## How to get to it (user POV)

- Tap a bot row, or `Open chat` on a Work card, then use the system Back gesture.

## Driving it with adb and uiautomator

Preconditions: the seed left one Work card and the `Researcher` question (flow 8 needs the seed, like flow 4).

- **Open.** The composer `Message <bot>…` and the status text `Idle · …` show, and the bot's own question shows as visible text, so a wrong chat fails.
- **Back.** Press `KEYCODE_BACK` twice if a keyboard is open (the first closes it). The tab texts `Chats`, `Tasks`, `Computer`, `Files` show again, with the `Search bots and chats` field on Chats and `Running now` on Tasks.
- **Back then tap.** After the Work card step, on Chats: open Researcher, then in one adb shell `cmd input keyevent 4`, three `log` runs as spacing, `cmd input tap` on the Planner row saved before the open. logcat (monotonic) times HBotsBack `native pop` to the `bt-tap` mark (must be 100 ms or less); Planner's composer and question must show and Researcher's must not.
- **Tabs.** Tap Computer (texts `Live` and `Stats` show), Files (text `No files yet` or a file name shows), Chats.
- **Proof.** `adb logcat -d` for the whole run has 0 `FATAL EXCEPTION` and 0 `JavascriptException` or `ReactNativeJS` errors. Saved as `logcat.txt`.

## Gotchas

- A tap in the same frame as the native pop (about 20 ms after the app gets Back) is dropped before JS on every build: no `chat-open` line. The step runs once more after any miss; 06184f2feaf9 misses both. `sleep 0.05` in the adb shell costs 100 ms or more on the emulator, so the spacing is three `log` runs.

- Computer and Files have no chat entry, so they are visited only.
- Android 15 or later predictive back is not exercised by `keyevent`.
