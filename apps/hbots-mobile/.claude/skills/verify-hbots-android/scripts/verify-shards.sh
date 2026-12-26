#!/usr/bin/env bash
# The flows of verify.sh split over two emulators that run side by side, with one verdict at the end.
# Usage: bash verify-shards.sh <apk> [label] [--shards 2] [--only 1,2 | --tier blocking|async --base <live release sha>]
# Same arguments, exit codes and last RESULT line as verify.sh, so it can stand in for it: 0 = every flow PASS, 1 = a flow
# FAILED, 2 = a flow has no verdict (setup, device, link or doctor).
# Each shard is one verify.sh run with its own emulator and AVD ($VERIFY_AVD, $VERIFY_AVD-2, made when missing), adb server, throwaway server, tunnel,
# evidence folder and heavy-job slot. shard-plan.mjs shares out the flows. Fewer shards run when other emulators are up:
# the machine never has more than VERIFY_MAX_EMULATORS (2) in total.
# The laptop also runs hbots, and two emulators booting together held it at 100C: the next one boots only when the one before it is
# up, and all of them stay off the first physical core. Not a CPU quota: that freezes an emulator for the rest of each 0.1 s in
# which it goes over, and frozen phones drop taps (7 and 15 failed on an idle laptop, 26 Dec 2026).
# Env: as verify.sh. VERIFY_ADB_PORT, VERIFY_EMU_PORT and VERIFY_SERVER_PORT are the first shard's; the next ones count up.
set -uo pipefail
HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
VERIFY_WHY=""; RESULT_DONE=0; T0=$(date +%s); pids=()
# shellcheck disable=SC1091
. "$HERE/park-env.sh"
stop() { trap - TERM INT; [[ ${#pids[@]} -eq 0 ]] || { kill -TERM "${pids[@]}" 2>/dev/null; wait "${pids[@]}" 2>/dev/null; }; VERIFY_WHY="stopped"; exit "$1"; }
trap 'rc=$?; env_restore; [[ $RESULT_DONE -eq 1 ]] || echo "RESULT SETUP-FAIL (${VERIFY_WHY:-the script stopped early, exit $rc, see the lines above}) in $(( $(date +%s) - T0 ))s total"' EXIT
trap 'stop 143' TERM; trap 'stop 130' INT
fail() { VERIFY_WHY="$1"; echo "verify-shards: $1"; exit 2; }
env_park "$HERE" || fail "$VERIFY_WHY"
# shellcheck disable=SC1091
. "$HERE/env.sh"
usage="usage: verify-shards.sh <apk> [label] [--shards 2] [--only 1,2 | --tier blocking|async --base <live release sha>]"
APK=${1:-}; [[ -n "$APK" ]] || fail "$usage"
APK=$(realpath -m "$APK"); LABEL=${2:-run}; SHARDS=2; ONLY=""; TIER=""; BASE=""
shift $(( $# < 2 ? $# : 2 ))
while (( $# )); do
  case "$1" in
    --shards) SHARDS=${2:-}; shift 2 || shift ;;
    --only) ONLY=${2:-}; shift 2 || shift ;;
    --tier) TIER=${2:-}; shift 2 || shift ;;
    --base) BASE=${2:-}; shift 2 || shift ;;
    *) fail "unknown argument '$1' ($usage)" ;;
  esac
done
[[ "$SHARDS" =~ ^[1-9]$ ]] || fail "--shards must be 1 to 9, got '$SHARDS'"
[[ "${HBOTS_VERIFY_DEVICE:-laptop}" == laptop ]] || fail "shards run on the laptop emulators only"
if [[ -n "$TIER" ]]; then
  [[ -z "$ONLY" && -n "$BASE" ]] || fail "--tier needs --base and excludes --only"
  node "$HERE/select-flows.mjs" --repo "$ROOT" --base "$BASE" --head HEAD || fail "select-flows.mjs failed for base $BASE"
  ONLY=$(node "$HERE/select-flows.mjs" --repo "$ROOT" --base "$BASE" --head HEAD --list "$TIER") || fail "select-flows.mjs failed for base $BASE"
  if [[ -z "$ONLY" ]]; then RESULT_DONE=1; echo "RESULT PASS (no flows in the $TIER tier) in $(( $(date +%s) - T0 ))s total"; exit 0; fi
fi
up=$(running_emulators); free=$(( VERIFY_MAX_EMULATORS - up ))
if [[ $free -lt $SHARDS ]]; then
  SHARDS=$(( free < 1 ? 1 : free ))
  echo "verify-shards: $up emulator(s) already run here and the limit is $VERIFY_MAX_EMULATORS, so $SHARDS shard(s)"
fi
plan=$(node "$HERE/shard-plan.mjs" plan "$SHARDS" ${ONLY:+"$ONLY"}) || fail "no plan for flows '${ONLY:-all}'"
mapfile -t PLAN <<< "$plan"
ALL=$(IFS=,; echo "${PLAN[*]}")
GROUP="${HBOTS_VERIFY_EVIDENCE:-$S/evidence}/$LABEL-shards-$(date -u +%Y%m%dT%H%M%SZ)"; mkdir -p "$GROUP"
cpus=$(node -p 'const s = require("fs").readFileSync("/sys/devices/system/cpu/cpu0/topology/thread_siblings_list", "utf8").trim().split(",").flatMap((r) => { const [a, b = a] = r.split("-").map(Number); return Array.from({ length: b - a + 1 }, (_, i) => a + i); }); Array.from({ length: Number(process.argv[1]) }, (_, i) => i).filter((c) => !s.includes(c)).join(",")' "$(nproc --all)" 2>/dev/null)
pin=(); [[ -n "$cpus" ]] && taskset -c "$cpus" true 2>/dev/null && pin=(taskset -c "$cpus")
for i in "${!PLAN[@]}"; do
  # 90 s at most: a first shard that waits for a slot or never boots must not hold up the second.
  for (( w = 0; i > 0 && w < 90; w++ )); do
    grep -q -E '^device: booted|^RESULT' "$GROUP/s$i.log" 2>/dev/null && break; kill -0 "${pids[i-1]}" 2>/dev/null || break; sleep 1
  done
  n=$((i + 1)); avd=$VERIFY_AVD; [[ $i -eq 0 ]] || avd=$VERIFY_AVD-$n
  echo "verify-shards: shard $n runs flows ${PLAN[$i]}"
  env VERIFY_ENV_PARKED=1 HBOTS_VERIFY_EVIDENCE="$GROUP" VERIFY_AVD="$avd" VERIFY_ADB_PORT=$((VERIFY_ADB_PORT + i * 10)) \
    VERIFY_EMU_PORT=$((VERIFY_EMU_PORT + i * 2)) VERIFY_SERVER_PORT=$((VERIFY_SERVER_PORT + i * 10)) \
    "${pin[@]}" bash "$HERE/verify.sh" "$APK" "s$n" --only "${PLAN[$i]}" > >(tee "$GROUP/s$n.log" | sed -u "s/^/s$n | /") 2>&1 &
  pids+=("$!")
done
codes=()
for pid in "${pids[@]}"; do wait "$pid"; codes+=("$?"); done
pids=()
folders=(); for i in "${!PLAN[@]}"; do for dir in "$GROUP/s$((i + 1))"-*/; do [[ -d "$dir" ]] && folders+=("$dir"); done; done
joined=$(node "$HERE/shard-plan.mjs" join "$ALL" "${folders[@]}"); rc=$?
sed '$d' <<< "$joined"
summary=$(tail -1 <<< "$joined")
# A shard that broke after its last flow (cleanup, a lock still held) must not read as a pass.
for code in "${codes[@]}"; do [[ $rc -ne 0 || $code -eq 0 ]] || { rc=2; summary="$summary, but a shard ended with exit $code"; }; done
word=SETUP-FAIL; [[ $rc -eq 0 ]] && word=PASS; [[ $rc -eq 1 ]] && word=FAIL
line="RESULT $word ($summary) in $(( $(date +%s) - T0 ))s total on ${#PLAN[@]} emulator(s), shard exits ${codes[*]}, evidence $GROUP"
RESULT_DONE=1; echo "$line" | tee "$GROUP/RESULT"
exit "$rc"
