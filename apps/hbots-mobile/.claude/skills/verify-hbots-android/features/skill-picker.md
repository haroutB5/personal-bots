# Skill picker

Typing `skill/` in the composer opens the curated skill list above the keyboard. The text after it filters the list. A tap turns the pick into a chip and removes the typed trigger; the next send carries the chips to the bot, which gets the provider's skill instruction above the text, while the bubble shows only the text and a small `Skill: <label>` tag.

## Sub-features

- `list-open` `skill/` shows rows with label and description, Cinetic and Taste first (the allowlist order).
- `filter` `skill/remo` leaves Remotion alone.
- `chip` a tap adds `Skill: Remotion` and takes `skill/remo` out of the box.
- `back` Back closes only the list (the first Back may close the keyboard), the text stays; that trigger stays closed until it is deleted.
- `chip-x` the chip's x (`Remove skill Taste`) removes that chip only.
- `send` the bot gets the Claude instruction for both skills above `SKILLTEST`; the bubble shows `SKILLTEST` and the two tags, the chips are gone.

## How to get to it (user POV)

- In a chat, type `skill/` at the start of the box or after a space.

## Driving it with adb and uiautomator

Preconditions: `srv.mjs` copies `apps/server/src/personal/skillPicker/skill-picker.json` to the throwaway `config/skill-picker.json` and writes a stub shared plugin (`bot-plugins/_shared`) with one stub SKILL.md per allowlisted skill. `taste-skill` keeps its real front matter name `design-taste-frontend`, and `poteto-mode` is user-invocable only, as in the real plugin.

- **Open.** Type `skill/` in the Developer chat. Rows are found by their description `Use skill <label>`. Screenshot `f19-list-open.png`.
- **Filter.** Type `remo`. Only `Use skill Remotion` is drawn. Screenshot `f19-filtered.png`.
- **Pick.** Tap it: `Skill: Remotion` is drawn, the list (`skill-picker-list`) is gone, the box no longer holds `skill/`. Screenshot `f19-chip.png`.
- **Back.** Type `skill/cin`, press Back (twice when the first only closed the keyboard). The list is gone, the box still ends `skill/cin`. Clear the box with select-all and delete (Backspace on an empty box would take the last chip), type `skill/cin`, tap Cinetic.
- **x.** Type `skill/tas`, tap Taste, tap `Remove skill Taste`.
- **Send.** Type `SKILLTEST`, Send. Screenshot `f19-two-chips.png` before and `f19-sent.png` after. The fake bot log line is exactly the instruction for remotion-best-practices then cinetic-studio, a blank line, then `SKILLTEST`.
