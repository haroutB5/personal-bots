# Skill picker allowlist

`skill-picker.json` is the curated list the phone's `skill/` picker shows.
The server reads it from `<data root>/config/skill-picker.json`
(for dev: `~/.personal-bots/dev/config/skill-picker.json`), or from the path in
`T3CODE_PERSONAL_SKILL_PICKER_FILE`. Copy this file there to turn the picker on.

- A missing or empty file means an empty list.
- Each entry is `{ name, label, description }`. `name` is the skill folder in the
  shared plugin (`bot-plugins/_shared/.claude/skills/<name>`); entries not installed
  there are skipped. Bots' own plugin skills are never offered.
- A pack is one entry pointing at its router skill (Remotion → `remotion-best-practices`,
  PStack → `poteto-mode`).
- The server rechecks the file at most every 5 seconds and reloads it when it changes.
