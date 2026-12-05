# Helper status and hidden reports (1.67.86)

Harout: "I want you to add somewhere a status when helpers are running, how many and what model and effort. Also I don't want them to reply through my message box. Just keep it in the background I don't need to see the helpers message back to the bot." Asked about task results and release notices too: "Hide those too".

A bot's helper (a Claude subagent or Codex spawned agent) that finishes wakes the bot with its report. The server writes that report as a user-role row (`createdBy: "agent"`, `creationSource: "provider"`) so the bot's next turn has something to start from, and the phone drew it as a bubble on Harout's side of the chat, as if he had typed it. The same was true of a delegated task's result handed back to the lead ("[Task continuation] …"), the release waiter's notice, the task runner's stuck alert and the server's own "carry on" prompts.

Now those rows are kept out of sight (the bot still reads them; its reply says what happened), and while helpers run a one-line chip under the chat header says how many and on what: "2 helpers · Sonnet 5.5 M, Haiku 5.5 M". A tap lists each helper by name with its model and effort in words and how long it has run. The chip goes when the last one finishes.

## Sub-features

- `chip` one line under the header status line, at most 24 dp of text, a model and an effort letter ("Sonnet 5.5 M").
- `list` a tap shows "2 helpers running" and each helper's name with "<model> · <effort> effort".
- `report-hidden` after the helpers finish, the bot's reply is drawn, the chip is gone and no report bubble is drawn.
- `owner-kept` the owner's own message with a photo keeps its bubble and its image.
- `continuation-hidden` a delegated task's result handed to the lead is not drawn as a bubble.
- Release notices, stuck alerts and the server's other turn starters are covered by unit tests only (`injectedTurns.test.ts`): the throwaway server does not raise them on demand.
- Unit tests: `injectedTurns.test.ts`, `helperStatus.test.ts` (personal-client), `HelperStatusChip.reconciler.test.ts` (mobile), `claudeSubagentDefaults.test.ts` and the Claude adapter's "labels a personal bot's model-less helpers" (server).

## Driving it with adb and uiautomator

Flow 17 attaches one photo in Developer's chat and sends `HELPERS25 keep my photo`. The fake CLI answers with two Agent tool calls that name no model (one general-purpose, one Explore), a `task_started` frame for each and a reply, and ends its turn with both running. 25 s later, idle, it sends a `task_notification` for each, then wakes itself (init, a reply "HELPERS done: …", a result with `origin: task-notification`), the way the real CLI does. The flow waits for the chip, measures it, taps it for the list (`f17-helper-chip`, `f17-helper-list`), waits for the bot's reply and the chip to go (`f17-report-hidden`), and checks that no drawn text is a report, a "[Task continuation]", a completion notice, a release notice or a stuck alert, and that the owner's message and photo are drawn. Then Assistant delegates `TASKDONE` to Researcher with `MCPONCE delegate_task`; once the fake log shows Assistant was handed the result, the flow waits 6 s and checks the same (`f17-continuation-hidden`).
