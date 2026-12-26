#!/usr/bin/env bash
# hbots live checks, 5 minutes after a release goes live (replaces the per-release
# qa/<task>/ship/livecheck.sh copies). Writes <qa-dir>/LIVE-CHECKS.md. Read-only: it changes
# nothing. tools/hbots-release-finish.sh runs it at the end of a live_verified release; it can
# also be run by hand.
#
# Server errors are counted from the systemd journal of hbots.service since the runner's
# activatedAt (the server logs to the journal; there is no server*.log file on Omarchy, which
# is why the old copy reported "file none").
set -uo pipefail

usage() {
  cat <<'EOF'
Usage: hbots-release-livecheck.sh --version X.Y.Z --qa-dir <dir> [--worktree <release worktree>]
       [--delay-sec <seconds after verifiedAt, default 300>] [--wait-finish] [--repo <main checkout>]
  --wait-finish  first wait (up to 5 h) until <qa-dir>/finish.log says "finisher done".
EOF
}

VERSION=; QA=; WT=; DELAY=300; WAIT_FINISH=no; REPO=/home/harout/Claude/AI/personal-bots
while (( $# )); do
  case $1 in
    --version) VERSION=${2-}; shift;;
    --qa-dir) QA=${2-}; shift;;
    --worktree) WT=${2-}; shift;;
    --delay-sec) DELAY=${2-}; shift;;
    --wait-finish) WAIT_FINISH=yes;;
    --repo) REPO=${2-}; shift;;
    -h|--help) usage; exit 0;;
    *) echo "unknown argument: $1" >&2; usage >&2; exit 2;;
  esac
  shift
done
[[ $VERSION =~ ^[0-9]+\.[0-9]+\.[0-9]+$ && -n $QA && -d $QA && $DELAY =~ ^[0-9]+$ ]] || { usage >&2; exit 2; }

N=/home/harout/.local/share/mise/installs/node/24.22.3/bin/node
RES=/home/harout/.personal-bots/run/restart-$VERSION-result.json
OUT=$QA/LIVE-CHECKS.md

if [[ $WAIT_FINISH == yes ]]; then
  deadline=$(( $(date +%s) + 18000 ))
  while (( $(date +%s) < deadline )); do
    grep -q "finisher done" "$QA/finish.log" 2>/dev/null && break
    sleep 15
  done
fi

field() {
  "$N" -e 'try{const r=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));const v=r[process.argv[2]];console.log(v===undefined||v===null?"":String(v))}catch(e){console.log("")}' "$RES" "$1"
}
st=$(field status)
verified=$(field verifiedAt)
activated=$(field activatedAt)
if [[ $st == live_verified && -n $verified ]]; then
  due=$(( $(date -d "$verified" +%s) + DELAY ))
  now=$(date +%s)
  (( due > now )) && sleep $(( due - now ))
fi

# Journal ERROR/FATAL count since activation (fallback: the last DELAY+60 seconds).
since=${activated:+$(date -d "$activated" '+%Y-%m-%d %H:%M:%S')}
since=${since:-"-$(( DELAY + 60 ))s"}
journal=$(journalctl --user -u hbots.service --since "$since" --no-pager -o short-iso 2>&1)
jlines=$(printf '%s\n' "$journal" | grep -vc '^-- ' || true)
jerr=$(printf '%s\n' "$journal" | grep -cE '\b(ERROR|FATAL)\b' || true)
jwarn=$(printf '%s\n' "$journal" | grep -cE '\bWARN(ING)?\b' || true)

{
  echo "# $VERSION live checks ($(date -u +%FT%TZ))"
  echo "- runner status: ${st:-unreadable} (activatedAt ${activated:-?}, verifiedAt ${verified:-?})"
  echo "- current.txt: $(cat /home/harout/.personal-bots/releases/current.txt 2>&1)"
  echo "- version.txt: $(curl -s --max-time 5 http://127.0.0.1:38472/version.txt | head -4 | tr '\n' ' ')"
  echo "- hbots.service: $(systemctl --user is-active hbots.service 2>&1) since $(systemctl --user show -p ActiveEnterTimestamp --value hbots.service)"
  echo "- listeners :38472: $(ss -ltnpH 'sport = :38472' | wc -l)"
  echo "- unauth push/sent: $(curl -s -o /dev/null -w '%{http_code}' -X POST --max-time 5 http://127.0.0.1:38472/api/personal/push/sent)"
  echo "- journal (hbots.service since $since): $jerr ERROR/FATAL lines, $jwarn WARN lines, $jlines lines read"
  if (( jerr > 0 )); then
    echo '```'; printf '%s\n' "$journal" | grep -E '\b(ERROR|FATAL)\b' | tail -20 | cut -c1-400; echo '```'
  fi
  echo "- latest.json:"; echo '```json'; cat /home/harout/.personal-bots/dev/android-updates/latest.json 2>&1; echo; echo '```'
  echo "- client-compat: $(curl -s --max-time 5 http://127.0.0.1:38472/api/personal/client-compat | head -c 600)"
  echo "- main: $(git -C "$REPO" rev-parse HEAD) origin: $(git -C "$REPO" rev-parse origin/personal-bots/main)"
  [[ -n $WT ]] && echo "- worktree present: $([ -d "$WT" ] && echo yes || echo no) ($WT)"
} > "$OUT" 2>&1
echo "wrote $OUT (journal ERROR/FATAL=$jerr)"
