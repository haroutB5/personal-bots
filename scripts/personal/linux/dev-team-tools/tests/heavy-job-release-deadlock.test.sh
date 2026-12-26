#!/usr/bin/env bash
# Reproduces the hbots 1.68.6 deadlock (17 Dec 2026) between an armed release and a
# bot turn sitting in heavy-job.sh's release wait, using the REAL release waiter code
# (takeLook/busyReasons/waitForIdle from the installed, hash-pinned lib/idle.mjs).
#
# Nothing live is touched: the "armed release" is a transient unit with a test-only
# name (hjtest-release-run-*), the "server" is a python sleeper in its own transient
# scope, locks live under a temp HEAVY_JOB_BASE, and the waiter reads a temp HOME.
#
# Model of a bot turn (what the server does while an agent works):
#   - the "Agents are working" inhibitor loop `sh -c 'while kill -0 $0; do sleep 5; done' <server>`
#     runs in the server's cgroup;
#   - the provider writes a tool_progress event every 30 s while a tool runs.
# Times are scaled 1/10: heartbeat 3 s, events-quiet window 9 s, a look every 1.5 s.
#
# Usage: heavy-job-release-deadlock.test.sh OLD_HEAVY_JOB NEW_HEAVY_JOB
# Must run from an agent turn (cgroup under app-t3code-agents.slice), as bots do;
# case D forces the non-agent path with HEAVY_JOB_RELEASE_WAIT=wait.
set -euo pipefail
old=${1:?old heavy-job.sh}; new=${2:?new heavy-job.sh}
idle_lib=${IDLE_LIB:-/home/harout/.personal-bots/run/hbots-release-linux/lib}
tag=hjtest-$$
tmp=$(mktemp -d "${TMPDIR:-/tmp}/$tag.XXXX")
pass=0 fail=0
ok() { echo "PASS: $*"; pass=$((pass + 1)); }
bad() { echo "FAIL: $*"; fail=$((fail + 1)); }
pids=()
cleanup() {
  for p in "${pids[@]}"; do kill "$p" 2>/dev/null || true; done
  systemctl --user stop "$tag-release-run-1.service" "$tag-server.scope" 2>/dev/null || true
  rm -f "$tmp"/heavy*.lock "$tmp"/ran* "$tmp"/*.out 2>/dev/null || true
}
trap cleanup EXIT

grep -q '/app-t3code-agents\.slice/' /proc/$$/cgroup || { echo 'Run this from an agent turn (app-t3code-agents.slice).'; exit 2; }

# The old script only knows the real unit name; point its glob at the fake unit (nothing else changes).
sed "s/'hbots-release-run-\*\.service'/'$tag-release-run-*.service'/" "$old" > "$tmp/old-heavy-job.sh"
chmod +x "$tmp/old-heavy-job.sh"
grep -q "$tag-release-run" "$tmp/old-heavy-job.sh" || { echo 'could not retarget the old script'; exit 2; }

# Fake live server in its own scope, plus the server.json the waiter reads.
mkdir -p "$tmp/home/run" "$tmp/home/dev/userdata/logs/provider"
printf 'print()\n' > "$tmp/fake-bin.py"
systemd-run --user --scope --quiet --unit="$tag-server" -- python3 -c 'import time; time.sleep(3600)' "$tmp/fake-bin.py" serve &
pids+=($!)
for _ in $(seq 50); do systemctl --user is-active --quiet "$tag-server.scope" && break; sleep 0.1; done
scope=/sys/fs/cgroup$(systemctl --user show "$tag-server.scope" -p ControlGroup --value)
server=$(head -1 "$scope/cgroup.procs")
printf '{"pid":%s,"binPath":"%s"}\n' "$server" "$tmp/fake-bin.py" > "$tmp/home/run/server.json"
events=$tmp/home/dev/userdata/logs/provider/events.fake-thread.log

arm() { systemd-run --user --quiet --collect --unit="$tag-release-run-1" -- sleep 900; }
disarm() { systemctl --user stop "$tag-release-run-1.service" 2>/dev/null || true; }

common_env=(HEAVY_JOB_BASE="$tmp/heavy" HEAVY_JOB_RELEASE_CHECK=1 HEAVY_JOB_RELEASE_UNITS="$tag-release-run-*.service"
  HEAVY_JOB_MEMORY_HIGH=off HEAVY_JOB_SLOTS=1 HEAVY_JOB_MEMFREE_OVERRIDE_GB=64)

# A bot turn that runs one heavy job: inhibitor + heartbeat for exactly as long as the job runs.
turn() { # turn SCRIPT MARKER [extra env...]
  local script=$1 marker=$2; shift 2
  sh -c 'while kill -0 "$0" 2>/dev/null; do sleep 5; done' "$server" &
  local inhib=$!
  echo "$inhib" > "$scope/cgroup.procs"
  ( while :; do echo "tool_progress $(date -Is)" >> "$events"; sleep 3; done ) &
  local beat=$!
  set +e
  local t0=$SECONDS
  env "${common_env[@]}" "$@" "$script" --label "$tag" --wait-seconds 40 -- touch "$tmp/$marker" > "$tmp/$marker.out" 2>&1
  echo $? > "$tmp/$marker.exit"; echo $((SECONDS - t0)) > "$tmp/$marker.secs"
  set -e
  kill "$inhib" "$beat" 2>/dev/null; wait "$inhib" "$beat" 2>/dev/null || true
}

# The real waiter, scaled: 20 looks max, 4 quiet looks in a row = idle.
waiter() { # waiter LABEL -> prints idle=true|false and the last busy reason
  HBOTS_RELEASE_TEST=1 HBOTS_RELEASE_TEST_HOME="$tmp/home" HBOTS_RELEASE_TEST_LOCK="$tmp/heavy.lock" \
  HBOTS_RELEASE_TEST_CGROUP="$scope" HBOTS_RELEASE_TEST_EVENTS_QUIET_MS=9000 HBOTS_RELEASE_TEST_LOOK_MS=1500 \
  node --input-type=module -e '
    const { loadConfig } = await import(process.argv[1] + "/config.mjs");
    const { waitForIdle } = await import(process.argv[1] + "/idle.mjs");
    const cfg = loadConfig();
    const r = await waitForIdle(cfg, { looksLimit: 20 });
    const busy = r.looks.filter((l) => l.busyReason).map((l) => l.busyReason);
    const saw = (re) => busy.some((b) => re.test(b));
    console.log(`waiter[${process.argv[2]}] idle=${r.idle} looks=${r.looks.length} busyLooks=${busy.length}` +
      ` sawInhibitorSleep5=${saw(/cmd="sleep 5"/)} sawEvents=${saw(/events=/)}` +
      (busy.length ? `\n  lastBusy=${busy.at(-1).slice(0, 300)}` : ""));
  ' "$idle_lib" "$1"
}

echo "== A. before the fix: old heavy-job in a bot turn while a release is armed"
arm
rm -f "$events"; sleep 10   # events quiet before the turn starts
turn "$tmp/old-heavy-job.sh" ranA & tA=$!
sleep 2
outA=$(waiter before); echo "$outA"
[[ $outA == *"idle=false"* && $outA == *"sawInhibitorSleep5=true"* && $outA == *"sawEvents=true"* ]] && ok "waiter reports busy (inhibitor sleep 5 + events) while the old job waits" || bad "expected busy before the fix"
[[ ! -e $tmp/ranA ]] && ok "old job did not start its command under the armed release" || bad "old job ran under the release"
wait "$tA" || true
echo "  old job exit $(cat "$tmp/ranA.exit") (gave up at its --wait-seconds 40)"

echo "== B. after the fix: new heavy-job in a bot turn while a release is armed"
rm -f "$events"; sleep 10
turn "$new" ranB & tB=$!
sleep 2
outB=$(waiter after); echo "$outB"
wait "$tB" || true
[[ $outB == *"idle=true"* ]] && ok "waiter reports idle" || bad "expected idle after the fix"
[[ $(cat "$tmp/ranB.exit") == 75 ]] && ok "new job exited 75 after $(cat "$tmp/ranB.secs") s" || bad "new job exit $(cat "$tmp/ranB.exit")"
[[ ! -e $tmp/ranB ]] && ok "new job did not start its command under the armed release" || bad "new job ran under the release"
grep -q 'Nothing was started' "$tmp/ranB.out" && ok "message tells the bot to end its turn" || bad "message missing"
sed 's/^/  | /' "$tmp/ranB.out"

echo "== C. new heavy-job, job already waiting for a slot when the release is armed"
disarm
exec 6<>"$tmp/heavy-1.lock"; flock -n 6   # occupy the only slot
turn "$new" ranC & tC=$!
sleep 3; arm; start=$SECONDS
wait "$tC" || true
exec 6>&-
[[ $(cat "$tmp/ranC.exit") == 75 && ! -e $tmp/ranC ]] && ok "slot-waiting job left with 75 within $((SECONDS - start)) s of arming, command not run" || bad "slot wait: exit $(cat "$tmp/ranC.exit"), ran=$([[ -e $tmp/ranC ]] && echo yes || echo no)"

echo "== D. non-agent caller (HEAVY_JOB_RELEASE_WAIT=wait) still waits, then runs after the release"
env "${common_env[@]}" HEAVY_JOB_RELEASE_WAIT=wait "$new" --label "$tag" --wait-seconds 120 -- touch "$tmp/ranD" > "$tmp/ranD.out" 2>&1 & tD=$!
sleep 5
[[ ! -e $tmp/ranD ]] && kill -0 "$tD" 2>/dev/null && ok "non-agent job waits and has not run under the armed release" || bad "non-agent job did not wait"
disarm; start=$SECONDS
rcD=0; wait "$tD" || rcD=$?
[[ $rcD == 0 && -e $tmp/ranD ]] && ok "non-agent job ran $((SECONDS - start)) s after the release ended" || bad "non-agent job exit $rcD"

echo "== E. new heavy-job in a bot turn with no release armed runs normally"
turn "$new" ranE
[[ $(cat "$tmp/ranE.exit") == 0 && -e $tmp/ranE ]] && ok "job ran (exit 0)" || bad "exit $(cat "$tmp/ranE.exit")"

echo "== F. the test-only unit override is ignored on the live lock base"
# Live base (no HEAVY_JOB_BASE), fake unit armed, override set: the job must ignore the
# fake unit and run. It runs `true`, so it holds a live slot for milliseconds at most.
arm
rcF=0
env -u HEAVY_JOB_BASE HEAVY_JOB_RELEASE_UNITS="$tag-release-run-*.service" HEAVY_JOB_MEMORY_HIGH=off \
  "$new" --label "$tag-live-override-check" --wait-seconds 5 -- true > "$tmp/F.out" 2>&1 || rcF=$?
disarm
if systemctl --user list-units --state=active --plain --no-legend 'hbots-release-run-*.service' | grep -q .; then
  echo "  (a real release is armed now; F not meaningful, skipped)"
elif [[ $rcF == 0 ]]; then ok "live base ignored the fake unit and ran the command"
elif grep -q 'waiting (' "$tmp/F.out"; then echo "  (no live slot free within 5 s; F inconclusive, skipped)"
else bad "live base honoured the override (exit $rcF)"; sed 's/^/  | /' "$tmp/F.out"; fi

echo "== $pass passed, $fail failed"
((fail == 0))
