# Long press a message, then Reply

Long pressing a message opens the message menu (`Message`: Reply, Copy text, Select text, Cancel). Reply closes the menu and puts the message in the composer's reply bar: the sender's name and the message text, with a `Cancel reply` button. The next message goes to the bot with that quote.

## Sub-features

- `menu-open` a long press on a sent bubble and on a bot reply opens the menu.
- `reply-bar` Reply closes the menu and the reply bar names the sender and shows the message text.
- `quote-sent` the bot receives the quote with the next message.

## How to get to it (user POV)

- In a chat, press and hold a message for about a second, tap `Reply`.

## Driving it with adb and uiautomator

Preconditions: flow 7 left the `Developer` chat open and its reply bar closed.

- **Sent bubble.** Send `LPRESS`, wait for `Idle`. Hold the `LPRESS` bubble (`input swipe x y x y 900`). The visible texts `Copy text` and a `Reply` button show. Tap `Reply`. The menu is gone. The reply bar rows show the visible text `You` and `LPRESS` next to a `Cancel reply` button. Screenshots `f9-menu-the sent message.png`, `f9-reply-the sent message.png`.
- **Quote sent.** Send `LPQ`. The fake bot log prompt reads `[Replying to my earlier message: "LPRESS"]` before `LPQ`. The bot's answer `Got it.` plus `I received this quote with your message: …` shows as visible text.
- **Bot reply.** Wait for `Idle` and until the answer keeps its place for a second, read its position again, then hold it. Tap `Reply`. The reply bar rows show `Developer` and the text that starts `Got it.` and holds `I received this quote`. Tap `Cancel reply`. The bar is gone.

## Gotchas

- The end of a turn adds rows below the answer (`Context used`, `Worked 210ms`) and they push it up about 230 px. A position read when the text first shows is soon the position of the `Worked` row (1.68.22, a false FAIL). `drive.py`'s `settled` reads the position once the row is still, and the press follows at once, with no screenshot in between.
- A press that opens no menu is tried again only when the message moved around the press. A message that kept its place and opened no menu is a FAIL.
- The menu does not say whose it is. The name and text in the reply bar are the proof that it belonged to the pressed message.
- To prove this against late rows: `VERIFY_LATE_ROWS_MS=0,300,1500 bash scripts/verify.sh <apk> late --only 9` runs the flow once per number, with the turn ending that many ms after the answer.
- Both the bubble and the bot reply open the same menu sheet. The sheet is the code under test, so a broken Reply there fails both halves.
- Swipe-to-quote (flow 7) does not use the menu. A plant in the menu escapes flow 7 and is caught here.
- The reply bar shows one line. The dump holds the whole excerpt text.
