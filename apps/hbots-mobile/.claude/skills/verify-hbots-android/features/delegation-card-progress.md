# Delegated task card progress (1.67.81)

Harout could not read the delegated-task card on a 360 dp phone: it sized to its content (about 65% of the screen), the Interrupt button squeezed the bot's name and model line to "O... / O...", and while the task ran it only listed raw tool rows ("Command Execution", "Read /home/...").

Now the card takes the full chat row, the header has the bot's name and a line with provider, model and effort in words ("Claude Code · Sonnet 5.5 · High effort"), Interrupt sits in a footer row beside "Work record", and while the task runs the card lists the latest three points the bot finished ("Done so far", from the `done` list of its work record) and its next step. A bot that wrote no done points yet shows its decisions ("Progress notes"); a record with neither falls back to the recent steps.

## Sub-features

- `width` the card is the full row (at least 88% of the screen).
- `header` the bot's name and the provider · model · effort line are drawn, not squeezed (at least 120 dp wide).
- `points` "Done so far" with the three points and "Next: Run the emulator flow" while the card says Working.
- `interrupt` Interrupt is in the footer row with "Work record", below the header; tapping it ends the task and the points go.
- Unit tests: `delegationModel.test.ts` (points, fallback, masking, refresh key), `botModelLabel.test.ts` (`delegationCardBotLine`), `workRecord.test.ts` on the server (`done`).

## Driving it with adb and uiautomator

Flow 16 sends `MCPONCE delegate_task {"targetBot":"Developer","title":"QA progress card","objective":"WRPROGRESS50"}` to `Assistant`. Developer's fake turn (`WRPROGRESS<n>`) shows an `update_work_record` tool call the way the real CLI does, makes the call with three done points and a next step, then keeps its turn live for 50 s. The card re-reads the record when that call appears and finishes, and every 20 s while the task runs. The flow waits up to 45 s for the points, measures the card, the header lines and Interrupt from the dump, takes `f16-card-progress`, taps Interrupt and takes `f16-card-after-interrupt`.
