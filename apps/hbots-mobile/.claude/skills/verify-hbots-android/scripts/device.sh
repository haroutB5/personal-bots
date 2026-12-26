#!/usr/bin/env bash
# device.sh up | down | adb <args>: the emulator this skill drives.
#   up    the laptop emulator on our own adb server and ports (default). HBOTS_VERIFY_DEVICE=rig asks for the gaming PC rig instead:
#         rig.sh free, then up. A rig that is not free is a setup failure (exit 2), never a silent fall back to the laptop.
#         The laptop emulator runs only inside a heavy-job slot (verify.sh holds one). The rig route holds none.
#         The rig session is owned by VERIFY_OWNER_PID (verify.sh's own pid, alive until its cleanup ends). Without it
#         there is no owner and the 25 minute lease plus device.sh down end the session.
#   down  stops exactly what up started, by recorded pid or rig.sh down. Never by name.
#   snapshot  (laptop only, Faster releases step 7) boots the AVD once, writable, applies the QA presets (dark, 360x785
#         at DPR 3, animations off, font 1.0, airplane off) and saves quick-boot snapshot hbots-qa-base. `up` then loads it
#         with -no-snapshot-save instead of a cold boot. The snapshot stays pristine (Harout's guard 3): the disks are
#         rolled back to it on every load, and nothing is saved. Not with -read-only: emulator 37.2.13 then cannot load
#         any snapshot ("This is a disk-only snapshot") and boots cold. So two emulators need two AVDs (verify-shards.sh).
#         A cold boot is read-only. A stamp
#         next to it holds SNAP_VERSION and the system image build; a mismatch means a cold boot until snapshot runs again.
#         HBOTS_VERIFY_SNAPSHOT=off forces the cold boot. App permissions are not in it: drive.py reinstalls the app
#         each run, runs pm clear, then grants them.
set -uo pipefail
. "$(dirname "${BASH_SOURCE[0]}")/env.sh"
touch "$STATE"
get() { grep -E "^$1=" "$STATE" 2>/dev/null | tail -1 | cut -d= -f2-; }
put() { { grep -vE "^$1=" "$STATE" 2>/dev/null; echo "$1=$2"; } > "$STATE.new"; mv "$STATE.new" "$STATE"; }
ADBP=$(get ADB_PREFIX)
# The PC's sshd answers "Exceeded MaxStartups" to a share of new connections (5 of 14 measured, 18 Nov). rig.sh shows that as "PC unreachable"
# (exit 2) when its check is refused, or as "rig session ended early" with an empty log when the session link is refused (inferred). Only those two
# answers are retried, up to 5 attempts 4 s apart. Any other answer (busy, yielded to a game, not free) stands.
rig_try() {
  local out rc n
  for n in 1 2 3 4 5; do
    out=$(bash "$RIG" "$@" 2>&1); rc=$?
    if [[ $rc -ne 0 && ( "$out" == *"PC unreachable"* || "$out" == *"rig session ended early"* ) && $n -lt 5 ]]; then sleep 4; continue; fi
    break
  done
  printf '%s\n' "$out"; return $rc
}
SNAP=hbots-qa-base
SNAP_VERSION=1   # bump when the presets below change, so old snapshots are not loaded
SNAP_STAMP="$ANDROID_AVD_HOME/$VERIFY_AVD.avd/$SNAP.hbots-stamp"
AVD_CFG="$ANDROID_AVD_HOME/$VERIFY_AVD.avd/config.ini"
avd_cfg() { sed -n "s/^$1 *= *//p" "$AVD_CFG" 2>/dev/null | tail -1; }
# The image this AVD really boots, not a fixed one: a snapshot of another image must not count as current. Read when asked,
# because avd.sh may have made the AVD only a moment ago.
image_build() {
  local dir="$ANDROID_HOME/$(avd_cfg image.sysdir.1)" print rev
  print=$(sed -n 's/^ro.system.build.fingerprint=//p' "$dir/build.prop" 2>/dev/null | head -1); rev=$(sed -n 's/^Pkg.Revision=//p' "$dir/source.properties" 2>/dev/null | head -1)
  printf '%s/r%s' "${print:-unknown}" "${rev:-unknown}"
}
snap_want() { printf 'version=%s image=%s\n' "$SNAP_VERSION" "$(image_build)"; }
start_emulator() {
  setsid nohup emulator -avd "$VERIFY_AVD" -port "$VERIFY_EMU_PORT" "$@" -no-window -no-audio -no-boot-anim \
    -gpu swiftshader_indirect -memory 2048 -accel on > "$LOGS/emulator.log" 2>&1 < /dev/null &
  put EMU_PID "$!"
}
stop_emulator() {
  local epid; epid=$(get EMU_PID)
  $(get ADB_PREFIX) emu kill >/dev/null 2>&1
  for _ in $(seq 1 20); do kill -0 "$epid" 2>/dev/null || break; sleep 1; done
  if kill -0 "$epid" 2>/dev/null; then kill "$epid" 2>/dev/null; sleep 2; fi
  ! kill -0 "$epid" 2>/dev/null
}
# Quick boot counts only when the emulator says it loaded the snapshot. It never fails by itself: an ignored or broken
# snapshot is a line in emulator.log and then a cold boot, which went unnoticed in 19 of 23 runs in Dec 2026.
snap_loaded() {
  local epid; epid=$(get EMU_PID)
  for _ in $(seq 1 120); do
    grep -q "Successfully loaded snapshot '$SNAP'" "$LOGS/emulator.log" && return 0
    grep -q -i -E 'ignoring -snapshot|-no-snapshot from AVD|failed to load snapshot|performing a (cold boot|full startup)' "$LOGS/emulator.log" && return 1
    kill -0 "$epid" 2>/dev/null || return 1
    sleep 0.5
  done
  return 1
}
snap_ok() {
  if [[ "$(avd_cfg fastboot.forceColdBoot)" == yes ]]; then echo "device: $VERIFY_AVD has fastboot.forceColdBoot=yes, so no snapshot can load"; return 1; fi
  [[ ${HBOTS_VERIFY_SNAPSHOT:-on} != off && -f "$SNAP_STAMP" && -d "$ANDROID_AVD_HOME/$VERIFY_AVD.avd/snapshots/$SNAP" ]] &&
    [[ "$(cat "$SNAP_STAMP")" == "$(snap_want)" ]]
}
wait_boot() {
  local t0=$SECONDS
  timeout 120 $ADBP wait-for-device || { echo "device: adb did not see the emulator in 120 s (see emulator.log)"; exit 2; }
  # Each poll has its own timeout: a single adb shell can block forever on a wedged emulator, and then the 240 s guard never runs.
  # boot_completed can be 1 while the window service is still missing (seen on a cold Android 17 boot), and then no preset sticks.
  until [[ "$(timeout 5 $ADBP shell 'getprop sys.boot_completed; service check window' 2>/dev/null | tr -d '\r' | tr '\n' ' ')" == "1 Service window: found "* ]]; do
    [[ $((SECONDS - t0)) -lt 240 ]] || { echo "device: no boot in 240 s (see emulator.log)"; exit 2; }
    sleep 1
  done
}
# The QA presets. Applied before the snapshot is saved and again after every boot (cheap and idempotent).
presets() {
  $ADBP shell wm size 1080x2355 >/dev/null; $ADBP shell wm density 480 >/dev/null
  $ADBP shell cmd uimode night yes >/dev/null 2>&1
  for k in window_animation_scale transition_animation_scale animator_duration_scale; do $ADBP shell settings put global $k 0; done
  $ADBP shell settings put system font_scale 1.0
  # No stylus handwriting: after the raw multi-touch of flow 15 the keyboard can take the next composer tap for a stylus and
  # open its one-time "Try out your stylus" sheet over the composer, which swallows the typed message (flow 16, 1.67.81).
  $ADBP shell settings put secure stylus_handwriting_enabled 0 >/dev/null 2>&1 || true
  $ADBP shell input keyevent KEYCODE_WAKEUP; $ADBP shell wm dismiss-keyguard >/dev/null 2>&1
}
cmd=${1:-}; shift || true
case "$cmd" in
adb) exec $ADBP "$@" ;;
snapshot)
  [[ -z "$(get DEVICE_MODE)" ]] || { echo "device: an emulator from this state file is up; run device.sh down first"; exit 2; }
  for p in "$VERIFY_ADB_PORT" "$VERIFY_EMU_PORT" $((VERIFY_EMU_PORT + 1)); do
    ss -ltn 2>/dev/null | grep -q "[:.]$p " && { echo "device: port $p is taken"; exit 2; }
  done
  bash "$(dirname "${BASH_SOURCE[0]}")/avd.sh" ensure || exit 2
  export ANDROID_ADB_SERVER_PORT=$VERIFY_ADB_PORT
  ADBP="adb -P $VERIFY_ADB_PORT -s emulator-$VERIFY_EMU_PORT"
  rm -f "$SNAP_STAMP"
  t0=$SECONDS
  setsid nohup emulator -avd "$VERIFY_AVD" -port "$VERIFY_EMU_PORT" -no-snapshot-load -no-window -no-audio -no-boot-anim \
    -gpu swiftshader_indirect -memory 2048 -accel on > "$LOGS/emulator-snapshot.log" 2>&1 < /dev/null &
  epid=$!
  stop_snap() { $ADBP emu kill >/dev/null 2>&1; for _ in $(seq 1 30); do kill -0 "$epid" 2>/dev/null || break; sleep 1; done
    kill -0 "$epid" 2>/dev/null && kill "$epid" 2>/dev/null; adb -P "$VERIFY_ADB_PORT" kill-server >/dev/null 2>&1; }
  trap stop_snap EXIT
  wait_boot
  presets
  if [[ "$($ADBP shell settings get global airplane_mode_on | tr -d '\r')" != 0 ]]; then
    $ADBP shell cmd connectivity airplane-mode disable >/dev/null 2>&1 || $ADBP shell settings put global airplane_mode_on 0
  fi
  # Let the first-boot jobs settle, so the snapshot is not taken mid-dexopt, and save only a system that stays up.
  core() { $ADBP shell pidof surfaceflinger system_server 2>/dev/null | tr -d '\r'; }
  before=""
  for try in 1 2 3 4; do
    before=$(core); sleep 20
    [[ $(wc -w <<< "$before") -eq 2 && "$(core)" == "$before" ]] && break
    echo "device: Android restarted while settling, waiting again ($try)"; wait_boot; presets; before=""
  done
  [[ -n "$before" ]] || { echo "device: Android keeps restarting on $VERIFY_AVD, no snapshot saved"; exit 2; }
  $ADBP emu avd snapshot save "$SNAP" | tr -d '\r' | grep -q OK || { echo "device: snapshot save failed"; exit 2; }
  snap_want > "$SNAP_STAMP"
  echo "device: saved snapshot $SNAP of $VERIFY_AVD in $((SECONDS - t0)) s ($(snap_want | tr -d '\n'))"
  ;;
up)
  [[ -z "$(get DEVICE_MODE)" ]] || { echo "device: an earlier run is not cleaned up (state.env). Run scripts/cleanup.sh first."; exit 2; }
  mode=laptop; reason="default device"
  case "${HBOTS_VERIFY_DEVICE:-laptop}" in
  laptop) ;;
  rig)
    owner=(); [[ -n "${VERIFY_OWNER_PID:-}" ]] && owner=(--owner "$VERIFY_OWNER_PID")
    reason=$(rig_try free); rc=$?
    [[ $rc -eq 0 ]] || { echo "device: HBOTS_VERIFY_DEVICE=rig but the rig refused (exit $rc): $reason"; exit 2; }
    RIG_WHO="${RIG_WHO:-Builder 2: verify-hbots-android}" rig_try up FindX9Pro-Rig --max-minutes 25 "${owner[@]}" >"$LOGS/rig-up.log" 2>&1 \
      || { echo "device: HBOTS_VERIFY_DEVICE=rig but rig up failed (rig-up.log)"; exit 2; }
    mode=rig; reason="rig free" ;;
  *) echo "device: HBOTS_VERIFY_DEVICE must be laptop (default) or rig, got '${HBOTS_VERIFY_DEVICE}'"; exit 2 ;;
  esac
  echo "device: mode=$mode ($reason)"
  put DEVICE_REASON "$(printf '%s' "$reason" | tr '\n=' '  ' | cut -c1-200)"
  if [[ $mode == rig ]]; then
    put DEVICE_MODE rig; put BOOT rig; put ADB_PREFIX "adb -P 5091 -s emulator-5592"
  else
    for p in "$VERIFY_ADB_PORT" "$VERIFY_EMU_PORT" $((VERIFY_EMU_PORT + 1)); do
      ss -ltn 2>/dev/null | grep -q "[:.]$p " && { echo "device: port $p is taken, set VERIFY_ADB_PORT / VERIFY_EMU_PORT"; exit 2; }
    done
    bash "$(dirname "${BASH_SOURCE[0]}")/avd.sh" ensure || { echo "device: no AVD $VERIFY_AVD and it could not be created"; exit 2; }
    kb=$(awk '/^MemAvailable:/ {print $2}' /proc/meminfo)
    [[ $kb -ge 4718592 ]] || { echo "device: only $((kb / 1024)) MB free, an Android 17 emulator takes about 4 GB. Stop something or wait."; exit 2; }
    export ANDROID_ADB_SERVER_PORT=$VERIFY_ADB_PORT
    for _ in $(seq 1 60); do
      [[ $(running_emulators) -ge $VERIFY_MAX_EMULATORS ]] || break
      [[ $_ -gt 1 ]] || echo "device: $(running_emulators) emulators already run on this machine, waiting up to 10 min for one to close"
      sleep 10
    done
    [[ $(running_emulators) -lt $VERIFY_MAX_EMULATORS ]] || { echo "device: $VERIFY_MAX_EMULATORS emulators already run on this machine, not starting another"; exit 2; }
    t0=$SECONDS
    put DEVICE_MODE laptop; put ADB_PREFIX "adb -P $VERIFY_ADB_PORT -s emulator-$VERIFY_EMU_PORT"; put BOOT cold
    if snap_ok; then
      echo "device: quick boot from snapshot $SNAP"
      start_emulator -snapshot "$SNAP" -no-snapshot-save
      if snap_loaded; then put BOOT quick
      else
        echo "device: QUICK BOOT FAILED, starting again cold: $(grep -m1 -i -E 'ignoring|disk-only|failed to load|error|fatal' "$LOGS/emulator.log")"
        cp "$LOGS/emulator.log" "$LOGS/emulator-quick-failed.log"
        stop_emulator || { echo "device: emulator pid $(get EMU_PID) still alive"; exit 2; }
      fi
    else echo "device: cold boot (no current snapshot $SNAP; device.sh snapshot makes one)"; fi
    [[ "$(get BOOT)" == quick ]] || start_emulator -no-snapshot -read-only
  fi
  ADBP=$(get ADB_PREFIX); t0=${t0:-$SECONDS}
  # An emulator that dies before adb sees it must not hang the run until the heavy-job limit: wait for the device at most 120 s.
  wait_boot
  presets
  # The rig emulator came up with airplane mode on and, after the size change, a "System UI isn't responding" box (18 Nov). Network on, box dismissed.
  if [[ "$($ADBP shell settings get global airplane_mode_on | tr -d '\r')" != 0 ]]; then
    $ADBP shell cmd connectivity airplane-mode disable >/dev/null 2>&1 || { $ADBP shell settings put global airplane_mode_on 0; $ADBP shell am broadcast -a android.intent.action.AIRPLANE_MODE >/dev/null 2>&1; }
    echo "device: airplane mode was on, turned off"
  fi
  for _ in $(seq 1 20); do
    xml=$($ADBP exec-out "uiautomator dump /sdcard/ui.xml >/dev/null 2>&1; cat /sdcard/ui.xml" 2>/dev/null)
    grep -q "isn't responding" <<< "$xml" || break
    echo "device: dismissing an ANR box"
    b=$(grep -o 'text="Wait"[^>]*bounds="\[[0-9]*,[0-9]*\]\[[0-9]*,[0-9]*\]"' <<< "$xml" | grep -o '\[[0-9]*,[0-9]*\]\[[0-9]*,[0-9]*\]' | head -1)
    if [[ -n "$b" ]]; then IFS=',][' read -r _ l t _ r bt _ <<< "$b"; $ADBP shell input tap $(( (l + r) / 2 )) $(( (t + bt) / 2 )); fi
    sleep 3
  done
  echo "device: booted in $((SECONDS - t0)) s ($(get BOOT) boot), $($ADBP shell getprop ro.build.version.sdk | tr -d '\r') sdk, $($ADBP shell wm size | tr -d '\r' | tail -1), $($ADBP shell wm density | tr -d '\r' | tail -1)"
  ;;
down)
  mode=$(get DEVICE_MODE)
  if [[ $mode == rig ]]; then bash "$RIG" down 2>&1 | tail -2
  elif [[ $mode == laptop ]]; then
    epid=$(get EMU_PID)
    stop_emulator || { echo "device: emulator pid $epid still alive"; exit 1; }
    ANDROID_ADB_SERVER_PORT=$VERIFY_ADB_PORT adb kill-server >/dev/null 2>&1
    echo "device: emulator pid $epid stopped, adb server $VERIFY_ADB_PORT stopped"
  fi
  sed -i '/^DEVICE_MODE=/d;/^EMU_PID=/d;/^ADB_PREFIX=/d;/^DEVICE_REASON=/d;/^BOOT=/d' "$STATE"
  ;;
*) echo "usage: device.sh up|down|adb ..."; exit 2 ;;
esac
