#!/usr/bin/env bash
# Installs the daily upstream sync: copies the job to ~/.personal-bots/run/hbots-upstream-sync,
# renders hbots-upstream-sync.service and its failure unit, copies the timer into
# ~/.config/systemd/user, then daemon-reloads. It NEVER enables or starts the timer: that needs Harout's OK
# (`systemctl --user enable --now hbots-upstream-sync.timer`). If the timer is enabled when
# this runs, it says so and leaves it as it is.
#
# Usage: bash scripts/personal/linux/hbots-upstream-sync/install.sh [--dry-run] [--ai-dir DIR] [--node PATH]
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO="$(cd "$HERE/../../../.." && pwd)"
AI_DIR=/home/harout/Claude/AI
NODE_BIN=/home/harout/.local/share/mise/installs/node/24.22.3/bin/node
DRY=0
while [ $# -gt 0 ]; do
  case "$1" in
    --dry-run) DRY=1; shift ;;
    --ai-dir) AI_DIR=$2; shift 2 ;;
    --node) NODE_BIN=$2; shift 2 ;;
    *) echo "unknown argument: $1" >&2; exit 2 ;;
  esac
done
DEST="$HOME/.personal-bots/run/hbots-upstream-sync"
UNITS="$HOME/.config/systemd/user"
SYSTEMD="$REPO/scripts/personal/linux/systemd"
run() { if [ "$DRY" = 1 ]; then echo "would: $*"; else "$@"; fi; }

echo "repo $REPO"
echo "dest $DEST"
run mkdir -p "$DEST/lib"
for f in sync.mjs failed-start.mjs rehearse.mjs phone-compat-policy.json README.md; do run install -m 0644 "$HERE/$f" "$DEST/$f"; done
for f in "$HERE"/lib/*.mjs; do run install -m 0644 "$f" "$DEST/lib/$(basename "$f")"; done
for f in runbook-triage.md runbook-resolve.md verdict.schema.json; do run install -m 0644 "$REPO/scripts/personal/sync/$f" "$DEST/$f"; done
if [ "$DRY" = 0 ]; then
  git -C "$REPO" rev-parse HEAD > "$DEST/INSTALLED_FROM"
  echo "installed from $(cat "$DEST/INSTALLED_FROM")"
fi

render() { sed -e "s|@AI@|$AI_DIR|g" -e "s|@NODE@|$NODE_BIN|g" -e "s|@HOME@|$HOME|g" "$SYSTEMD/$1.in"; }
[ "$DRY" = 1 ] || mkdir -p "$UNITS"
for u in hbots-upstream-sync.service hbots-upstream-sync-failed.service; do
  if [ "$DRY" = 1 ]; then echo "would write $UNITS/$u:"; render "$u"; else render "$u" > "$UNITS/$u"; fi
done
run install -m 0644 "$SYSTEMD/hbots-upstream-sync.timer" "$UNITS/hbots-upstream-sync.timer"
run systemctl --user daemon-reload
state=$(systemctl --user is-enabled hbots-upstream-sync.timer 2>/dev/null || true)
echo "hbots-upstream-sync.timer: ${state:-unknown} (this script never enables it)"
