#!/usr/bin/env bash
# hbots perf: the Android journeys on a 3G-like link (lab numbers, see link.mjs for what is and is not slowed).
#
#   bash scripts/personal/perf/android3g/run.sh <x86_64 apk> <release sha12> <evidence dir> [--runs 3] [--seed 40]
#
# The whole run holds ONE heavy-job Android-lane slot (the lane queues it behind any emulator or Gradle job,
# with a deadline: ANDROID3G_WAIT seconds, default 5400). It starts its own emulator (verify skill's device.sh),
# throwaway server for <release> on 34671, link proxy on 34672 (control 34673) and quick tunnel to the proxy,
# then probe.py installs the APK, pairs, seeds a long chat at full speed and walks the journeys shaped.
# It stops exactly what it started (cleanup.sh with this run's own state file, and the proxy's PID).
# Result: <evidence dir>/3g-<stamp>/android3g.json, the proxy's logs (link-stats/frames/sent/deliveries.json) and
# breakdown.md (each journey's bytes by request and by WebSocket RPC); exit 0 every journey ended within budget.json,
# 1 one timed out, 2 setup failed, 3 every journey ended but a median is over its budget.
set -uo pipefail
A3G=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
CHECKOUT=$(git -C "$A3G" rev-parse --show-toplevel)
SCRIPTS="$CHECKOUT/apps/hbots-mobile/.claude/skills/verify-hbots-android/scripts"
usage="usage: run.sh <x86_64 apk> <release sha12> <evidence dir> [--runs N] [--seed N]"
[[ $# -ge 3 ]] || { echo "$usage" >&2; exit 2; }
APK=$(realpath -m "$1"); RELEASE=$2; OUT=$(realpath -m "$3"); shift 3
RUNS=3; SEED=40
while (($#)); do
  case "$1" in
    --runs) RUNS=${2:-}; shift 2 || shift ;;
    --seed) SEED=${2:-}; shift 2 || shift ;;
    *) echo "$usage" >&2; exit 2 ;;
  esac
done
[[ -f "$APK" ]] || { echo "android3g: no apk at $APK" >&2; exit 2; }
[[ "$RELEASE" =~ ^[0-9a-f]{12}$ && -f "/home/harout/.personal-bots/releases/$RELEASE/dist/bin.mjs" ]] || { echo "android3g: no staged release $RELEASE" >&2; exit 2; }
[[ "$RUNS" =~ ^[1-9][0-9]?$ && "$SEED" =~ ^[0-9]{1,3}$ ]] || { echo "$usage" >&2; exit 2; }
case "$OUT" in /home/harout/.personal-bots/dev|/home/harout/.personal-bots/dev/*) echo "android3g: $OUT is inside the live hbots" >&2; exit 2 ;; esac

if [[ -z "${ANDROID3G_INNER:-}" ]]; then
  mkdir -p "$OUT"
  exec env -u NODE_ENV ANDROID3G_INNER=1 bash /home/harout/Claude/AI/dev-team/tools/heavy-job.sh --lane android \
    --label "hbots android 3g" --work-dir "$CHECKOUT" --wait-seconds "${ANDROID3G_WAIT:-5400}" -- \
    bash "$A3G/run.sh" "$APK" "$RELEASE" "$OUT" --runs "$RUNS" --seed "$SEED"
fi

SRV_PORT=34671; LINK_PORT=34672; CTL_PORT=34673; PHONE_PORT=34674; PHONE_CTL=34675
# ANDROID3G_SIDE=phone (default): phone3g.py slows the phone's own link (its TLS handshakes to the Cloudflare
# edge included) through the AVD's http_proxy, and link.mjs only records and stalls. origin: link.mjs shapes
# between cloudflared and the server, as the first 1.67.71 baseline did (handshakes not slowed).
SIDE=${ANDROID3G_SIDE:-phone}
[[ "$SIDE" == phone || "$SIDE" == origin ]] || { echo "android3g: ANDROID3G_SIDE is phone or origin" >&2; exit 2; }
busy=$(ss -ltn | grep -cE ":($SRV_PORT|$LINK_PORT|$CTL_PORT|$PHONE_PORT|$PHONE_CTL) ")
[[ "$busy" == 0 ]] || { echo "android3g: a port of $SRV_PORT-$PHONE_CTL is in use" >&2; exit 2; }
EV="$OUT/3g-$(date -u +%Y%m%dT%H%M%SZ)"; mkdir -p "$EV"
export HBOTS_VERIFY_EVIDENCE="$OUT" VERIFY_STATE="$EV/state.env" VERIFY_LOGS="$EV" VERIFY_RELEASE="$RELEASE" \
  VERIFY_RUN_ID="a3g$(date -u +%Y%m%dT%H%M%S)-$$" VERIFY_SERVER_PORT="$SRV_PORT"
: > "$VERIFY_STATE"
# The verify scripts' own environment (adb and the SDK on PATH, ADB_MDNS_AUTO_CONNECT=0, the live-dev refusals).
# shellcheck disable=SC1091
. "$SCRIPTS/env.sh"
command -v adb > /dev/null || { echo "android3g: no adb on PATH after env.sh" >&2; exit 2; }
LINK_PID=""; PHONE_PID=""; ADBP=""
cleanup() {
  # The AVD keeps global settings across boots: never leave it pointing at a proxy that is gone.
  [[ -n "$ADBP" && -n "$PHONE_PID" ]] && $ADBP shell settings put global http_proxy :0 2>&1 \
    && echo "android3g: phone http_proxy reset ($($ADBP shell settings get global http_proxy 2>&1))"
  [[ -n "$PHONE_PID" ]] && kill "$PHONE_PID" 2>/dev/null && echo "android3g: phone link $PHONE_PID stopped"
  [[ -n "$LINK_PID" ]] && kill "$LINK_PID" 2>/dev/null && echo "android3g: link proxy $LINK_PID stopped"
  bash "$SCRIPTS/cleanup.sh" "$EV" 2>&1
}
trap 'cleanup 2>&1 | tee -a "$EV/run.log"' EXIT
trap 'exit 143' TERM; trap 'exit 130' INT
log() { echo "$(date -u +%T) android3g: $*" | tee -a "$EV/run.log"; }
step() { "$@" 2>&1 | tee -a "$EV/run.log"; return "${PIPESTATUS[0]}"; }

log "apk $(basename "$APK") release $RELEASE runs $RUNS seed $SEED side $SIDE, checkout $(git -C "$CHECKOUT" rev-parse --short=12 HEAD)"
step bash "$SCRIPTS/device.sh" up || { log "SETUP-FAIL device"; exit 2; }
ADBP=$(grep -E '^ADB_PREFIX=' "$VERIFY_STATE" | tail -1 | cut -d= -f2-)
step node "$SCRIPTS/srv.mjs" start "$EV/srv" || { log "SETUP-FAIL server"; exit 2; }
node "$A3G/link.mjs" --listen "$LINK_PORT" --target "$SRV_PORT" --control "$CTL_PORT" > "$EV/link.log" 2>&1 &
LINK_PID=$!
for _ in $(seq 50); do curl -s --max-time 1 "http://127.0.0.1:$CTL_PORT/now" > /dev/null && break; sleep 0.2; done
curl -s --max-time 2 "http://127.0.0.1:$CTL_PORT/now" > /dev/null || { log "SETUP-FAIL link proxy did not start ($EV/link.log)"; exit 2; }
PHONE_ARGS=()
if [[ "$SIDE" == phone ]]; then
  python3 -I "$A3G/phone3g.py" --listen "$PHONE_PORT" --control "$PHONE_CTL" --rate 384000 --delay 200 --log "$EV/phone3g.log" \
    > "$EV/phone3g.err" 2>&1 &
  PHONE_PID=$!
  for _ in $(seq 50); do curl -s --noproxy '*' --max-time 1 "http://127.0.0.1:$PHONE_CTL/now" > /dev/null && break; sleep 0.2; done
  curl -s --noproxy '*' --max-time 2 "http://127.0.0.1:$PHONE_CTL/now" > /dev/null || { log "SETUP-FAIL phone link did not start ($EV/phone3g.err)"; exit 2; }
  PHONE_ARGS=(--phone-proxy "$PHONE_PORT" --phone-control "$PHONE_CTL")
fi
VERIFY_SERVER_PORT=$LINK_PORT step bash "$SCRIPTS/tunnel.sh" up || { log "SETUP-FAIL tunnel"; exit 2; }
LINK_HOST=$(grep -E '^TUNNEL_URL=' "$VERIFY_STATE" | tail -1 | cut -d= -f2-)
UNIT=$(grep -E '^TUNNEL_UNIT=' "$VERIFY_STATE" | tail -1 | cut -d= -f2-)
step python3 -I -B "$A3G/probe.py" --scripts "$SCRIPTS" --apk "$APK" --adb "$ADBP" --evidence "$EV" --srv "$EV/srv" \
  --link-host "$LINK_HOST" --tunnel-unit "$UNIT" --tunnel-log "$EV/tunnel.log" --control "$CTL_PORT" --runs "$RUNS" --seed "$SEED" "${PHONE_ARGS[@]}"
rc=$?
[[ -n "$PHONE_PID" ]] && curl -s --noproxy '*' --max-time 10 "http://127.0.0.1:$PHONE_CTL/conns" > "$EV/phone-conns.json"
for dump in stats frames sent deliveries; do
  curl -s --max-time 10 "http://127.0.0.1:$CTL_PORT/$dump" > "$EV/link-$dump.json" || log "no /$dump from the link proxy"
done
[[ -f "$EV/android3g.json" ]] && node "$A3G/breakdown.mjs" "$EV" > "$EV/breakdown.md" 2>&1 && log "bytes by kind: $EV/breakdown.md"
[[ -f "$EV/android3g.json" ]] && node "$A3G/check.mjs" --table "$EV/android3g.json" 2>&1 | tee -a "$EV/run.log"
budget_rc=0
if [[ -f "$EV/android3g.json" ]]; then
  node "$A3G/check.mjs" --budget "$A3G/budget.json" "$EV/android3g.json" 2>&1 | tee -a "$EV/run.log"
  budget_rc=${PIPESTATUS[0]}
fi
[[ $rc -eq 0 && $budget_rc -ne 0 ]] && rc=3
case $rc in 0) verdict=PASS ;; 2) verdict=SETUP-FAIL ;; 3) verdict=OVER-BUDGET ;; *) verdict=FAIL ;; esac
log "RESULT $verdict evidence $EV"
exit "$rc"
