#!/usr/bin/env bash
# Kept so an old habit does the safe thing: the installer is ../release-install.mjs. It shows the
# diff, keeps a backup and can be undone. Without --apply it changes nothing.
set -euo pipefail
node=/home/harout/.local/share/mise/installs/node/24.22.3/bin/node
exec "$node" "$(dirname -- "${BASH_SOURCE[0]}")/../release-install.mjs" "$@"
