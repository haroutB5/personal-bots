#!/usr/bin/env bash
# Shared by every checkout. Keep fds 8 and 9 inherited so a surviving job keeps both locks.
#
# Two kinds of holder share this gate:
#   - a normal job: SHARED flock on omarchy-heavy.lock (the release gate) plus an
#     EXCLUSIVE flock on one of the slot files (omarchy-heavy-1.lock, -2.lock);
#   - the release runner: EXCLUSIVE flock on omarchy-heavy.lock.
# So up to HEAVY_JOB_SLOTS jobs run at once, the hbots server's cap probe (which
# counts a shared lock as held) sees every one of them, and the runner cannot
# restart the server while any job is running. A third job waits for a slot
# without holding the gate, so it never starves a waiting release.
set -euo pipefail
label='' workdir="$PWD" wait_seconds=10800 lane=light
while (($#)); do
  case "$1" in
    --label) label=${2:?}; shift 2;;
    --lane) lane=${2:?}; shift 2;;
    --work-dir) workdir=${2:?}; shift 2;;
    --wait-seconds) wait_seconds=${2:?}; shift 2;;
    --) shift; break;;
    *) echo 'Usage: heavy-job.sh --label NAME [--lane light|android] [--work-dir DIR] [--wait-seconds N] -- COMMAND [ARG...]' >&2; exit 2;;
  esac
done
[[ -n "$label" && $# -gt 0 && "$wait_seconds" =~ ^[0-9]+$ ]] || { echo 'Label and command required; wait must be seconds.' >&2; exit 2; }
# Two lanes (Faster releases step 6, 22 Nov 2026). light: tests, typechecks, installs;
# up to HEAVY_JOB_SLOTS at once. android: Gradle and the emulator; it also holds one of
# two exclusive Android slots, so at most two of them run at once (two emulators, or an
# emulator plus a Gradle build) while light jobs keep running beside them. Harout
# approved two on 29 Nov 2026 ("Yes, allow two"); it was one at a time before (guard 4).
[[ "$lane" == light || "$lane" == android ]] || { echo 'heavy-job: --lane must be light or android.' >&2; exit 2; }
cd -- "$workdir"
# Fail fast and plainly when the command cannot start, before taking a slot: otherwise
# the exec deep inside the memory scope dies with a Python traceback (Opuser, 22 Nov,
# `vp` is not on PATH; it lives in node_modules/.bin).
if [[ "$1" == */* ]]; then
  [[ -f "$1" && -x "$1" ]] || { echo "heavy-job: '$1' is not an executable file (from $PWD)." >&2; exit 127; }
elif ! type -P -- "$1" >/dev/null; then
  echo "heavy-job: command '$1' is not on PATH. Repo tools such as vp live in node_modules/.bin: run 'pnpm exec $1 ...' (or 'npx $1 ...') from the package folder, or 'bash -c \"...\"'." >&2
  exit 127
fi
# Single machine paths, independent of HOME, cwd, repo and XDG isolation.
# HEAVY_JOB_BASE exists for tests: it must stay an absolute path.
base=${HEAVY_JOB_BASE:-/home/harout/.personal-bots/run/omarchy-heavy}
slots=${HEAVY_JOB_SLOTS:-4}
min_free_gb=${HEAVY_JOB_MIN_FREE_GB:-6}
main=$base.lock
# Android slot 1 keeps the original file name, so holders from before the change stay valid.
# Slot 2 is taken only while MemAvailable is at least HEAVY_JOB_ANDROID_MIN_FREE_GB
# (an emulator is about 4 GB, a Gradle build 2-3 GB, on the 31 GB laptop).
android_slots=${HEAVY_JOB_ANDROID_SLOTS:-3}
android_min_free_gb=${HEAVY_JOB_ANDROID_MIN_FREE_GB:-8}
android_lock1=$base-android.lock
android_lock2=$base-android-2.lock
android_lock3=$base-android-3.lock
android_lock=$android_lock1
[[ "$base" == /* ]] || { echo 'HEAVY_JOB_BASE must be an absolute path.' >&2; exit 2; }
[[ "$slots" =~ ^[1-8]$ && "$min_free_gb" =~ ^[0-9]+$ ]] || { echo 'HEAVY_JOB_SLOTS must be 1 to 8; HEAVY_JOB_MIN_FREE_GB a whole number.' >&2; exit 2; }
[[ "$android_slots" =~ ^[1-3]$ && "$android_min_free_gb" =~ ^[0-9]+$ ]] || { echo 'HEAVY_JOB_ANDROID_SLOTS must be 1 to 3; HEAVY_JOB_ANDROID_MIN_FREE_GB a whole number.' >&2; exit 2; }
slot_for() { echo "$base-$1.lock"; }
# Slots 2 and up are taken only while MemAvailable is at least HEAVY_JOB_MIN_FREE_GB,
# so extra jobs never starve hbots. 4 slots by default on the 31 GB laptop (Harout, 19 Nov).
# HEAVY_JOB_MEMFREE_OVERRIDE_GB is test-only: a whole number that replaces the MemAvailable
# reading (both the light slots and Android slot 2), so tests never depend on the real RAM.
mem_free_gb() {
  if [[ ${HEAVY_JOB_MEMFREE_OVERRIDE_GB:-} =~ ^[0-9]+$ ]]; then echo "$HEAVY_JOB_MEMFREE_OVERRIDE_GB"; return; fi
  awk '/^MemAvailable:/ {print int($2 / 1048576)}' /proc/meminfo
}
try_slots() {
  local i l
  for ((i = 1; i <= slots; i++)); do
    if ((i > 1)) && (($(mem_free_gb) < min_free_gb)); then return 1; fi
    l=$(slot_for "$i")
    exec 9<>"$l"
    if flock -n 9; then lock=$l; return 0; fi
    exec 9>&-
  done
  return 1
}
print_holders() {
  local i
  printf 'heavy-job: waiting (%s slots busy or under %s GB free); holders:\n' "$slots" "$min_free_gb" >&2
  for ((i = 1; i <= slots; i++)); do cat "$(slot_for "$i")" >&2 2>/dev/null || true; done
  if [[ -e $main ]]; then printf 'gate: ' >&2; cat "$main" 2>/dev/null >&2 || true; fi
}
for ((i = 1; i <= slots; i++)); do
  l=$(slot_for "$i")
  if [[ -L "$l" || ( -e "$l" && ! -O "$l" ) ]]; then
    echo 'Unsafe lock owner or symlink; ask the owner to provision the shared lock.' >&2; exit 2
  fi
done
if [[ -e $main && ( -L $main || ! -O $main ) ]]; then
  echo 'Unsafe release-gate lock owner or symlink; ask the owner to provision it.' >&2; exit 2
fi
for l in "$android_lock1" "$android_lock2" "$android_lock3"; do
  if [[ -e $l && ( -L $l || ! -O $l ) ]]; then
    echo 'Unsafe Android lane lock owner or symlink; ask the owner to provision it.' >&2; exit 2
  fi
done
# Fd 7 points at whichever Android slot file this process (or its parent job) holds.
holds_android() {
  local t
  [[ -e /proc/$$/fd/7 ]] || return 1
  t=$(readlink /proc/$$/fd/7)
  [[ $t == "$android_lock1" || $t == "$android_lock2" || $t == "$android_lock3" ]]
}
# Try slot 1, then slot 2 (only while enough RAM is free). Fd 7 is inherited by the job.
try_android() {
  local n l
  for ((n = 1; n <= android_slots; n++)); do
    if ((n > 1)) && (($(mem_free_gb) < android_min_free_gb)); then return 1; fi
    case $n in 1) l=$android_lock1;; 2) l=$android_lock2;; *) l=$android_lock3;; esac
    exec 7<>"$l"
    if flock -n 7; then android_lock=$l; return 0; fi
    exec 7>&-
  done
  return 1
}
# The Android lane, waited for in the foreground (polling: two files cannot share one flock wait).
take_android() {
  [[ "$lane" == android ]] || return 0
  holds_android && return 0
  local last=-100 remaining
  until try_android; do
    if ((SECONDS - last >= 15)); then
      last=$SECONDS
      if ((android_slots > 1)); then
        printf 'heavy-job: waiting for the Android lane (%s slots; slots 2+ need %s GB free); holders:\n' "$android_slots" "$android_min_free_gb" >&2
      else
        printf 'heavy-job: waiting for the Android lane (1 slot); holder:\n' >&2
      fi
      printf '  slot 1: ' >&2; cat "$android_lock1" >&2 2>/dev/null || echo >&2
      if ((android_slots > 1)); then printf '  slot 2: ' >&2; cat "$android_lock2" >&2 2>/dev/null || echo >&2; fi
      if ((android_slots > 2)); then printf '  slot 3: ' >&2; cat "$android_lock3" >&2 2>/dev/null || echo >&2; fi
    fi
    ((SECONDS < deadline)) || exit 75
    # A nested job runs inside a job that already holds a slot, so it never exits for a release.
    ((nested)) || wait_out_release
    remaining=$((deadline - SECONDS))
    ((remaining > 2)) && remaining=2
    sleep "$remaining"
  done
  printf 'pid=%s started=%s label=%s cwd=%s lane=android\n' "$$" "$(date -Is)" "${label//$'\n'/ }" "$PWD" > "$android_lock"
}
nested=0
# Nested call inside a job that already holds both locks: just run the command.
if [[ ${HBOTS_HEAVY_JOB_HELD:-} == 1 && -e /proc/$$/fd/8 && -e /proc/$$/fd/9 ]] &&
   [[ $(readlink /proc/$$/fd/8) == "$main" && $(readlink /proc/$$/fd/9) == "$base-"*.lock ]]; then
  deadline=$((SECONDS + wait_seconds)); nested=1; take_android
  exec "$@"
fi
# A job started by the previous single-lock wrapper already owns the gate exclusively.
if [[ ${HBOTS_HEAVY_JOB_HELD:-} == 1 && -e /proc/$$/fd/9 ]] &&
   [[ $(readlink /proc/$$/fd/9) == "$main" ]]; then
  deadline=$((SECONDS + wait_seconds)); nested=1; take_android
  exec "$@"
fi
umask 077
deadline=$((SECONDS + wait_seconds))
# 0. An armed release waits for idle. With 4 slots new jobs could keep it waiting
#    for ever, so no new job starts while an hbots-release-run unit is active
#    (Poteto, 19 Nov). Running jobs finish normally. Only the live lock base is
#    checked, so tests with their own HEAVY_JOB_BASE are not affected.
live_base=/home/harout/.personal-bots/run/omarchy-heavy
# HEAVY_JOB_RELEASE_UNITS is test-only (a fake armed unit that real jobs never see):
# it is honoured only with a test HEAVY_JOB_BASE, so live jobs always watch the real units.
release_units='hbots-release-run-*.service'
[[ "$base" != "$live_base" && -n ${HEAVY_JOB_RELEASE_UNITS:-} ]] && release_units=$HEAVY_JOB_RELEASE_UNITS
release_armed() {
  [[ ( "$base" == "$live_base" || ${HEAVY_JOB_RELEASE_CHECK:-} == 1 ) && ${HEAVY_JOB_IGNORE_RELEASE:-} != 1 ]] || return 1
  [[ -n $(systemctl --user list-units --state=active --plain --no-legend "$release_units" 2>/dev/null) ]]
}
# 0a. Never wait for a release inside a bot's turn (deadlock, hbots 1.68.6, 17 Dec 2026).
#     The release waiter counts a bot's turn as busy for as long as it runs: the server's
#     "Agents are working" sleep inhibitor (whose `sleep 5` child is always new) and the
#     agent's 30-second tool_progress events. A turn sitting in this wait therefore kept
#     the release from ever going idle, and the release kept this job from starting, until
#     the task was stopped by hand (Opuser's typecheck, then Deeps' walkie Gradle build).
#     So a job started from an agent turn (its cgroup is under app-t3code-agents.slice)
#     exits 75 at once and starts nothing; the bot ends its turn and runs it again after
#     the release lands. Other callers (timers, scripts, a terminal) still wait.
#     HEAVY_JOB_RELEASE_WAIT=fail|wait overrides the detection.
# 0b. A refused bot must hear when it can go on, or it builds its own wait and holds the
#     release up that way (1.68.24, 28 Dec 2026: an `until systemctl ...` loop, one hour).
#     So its chat is noted in release-waiters/ beside the locks, and the hbots server wakes
#     it when no release unit is active any more. The server says it does that with a
#     `.server` file (pid and start time); without a live one (an older server) nothing is
#     noted and the old text stays. Fields: releaseWaiters.ts in apps/server.
#     Only the job label is written, never the command, which could carry a secret.
in_agent_turn() {
  case ${HEAVY_JOB_RELEASE_WAIT:-auto} in
    fail) return 0;;
    wait) return 1;;
  esac
  grep -q '/app-t3code-agents\.slice/' /proc/$$/cgroup 2>/dev/null
}
waiters_dir=${base%/*}/release-waiters
server_wakes_chats() {
  local pid ticks stat rest
  [[ -f $waiters_dir/.server && ! -L $waiters_dir && -O $waiters_dir ]] || return 1
  read -r pid ticks < "$waiters_dir/.server" || return 1
  [[ $pid =~ ^[0-9]+$ && $ticks =~ ^[0-9]+$ ]] || return 1
  stat=$(cat "/proc/$pid/stat" 2>/dev/null) || return 1
  read -ra rest <<< "${stat##*) }"
  [[ ${rest[19]:-} == "$ticks" ]]
}
note_waiting_chat() {
  local LC_ALL=C thread=${T3CODE_THREAD_ID:-} unit clean tmp
  [[ $thread =~ ^[A-Za-z0-9_][A-Za-z0-9_.:-]{0,127}$ ]] || return 1
  server_wakes_chats || return 1
  unit=$(systemctl --user list-units --state=active --plain --no-legend "$release_units" 2>/dev/null | awk 'NR == 1 {print $1}')
  unit=${unit//[^A-Za-z0-9_.@-]/}
  clean=${label//[^A-Za-z0-9 ._:\/+-]/ }
  tmp=$waiters_dir/.$thread.$$.tmp
  {
    printf '{"schema":1,"threadId":"%s","label":"%s","at":"%s","by":"heavy-job","unit":"%s"}\n' \
      "$thread" "${clean:0:120}" "$(date -u +%Y-%m-%dT%H:%M:%S.%3NZ)" "$unit" > "$tmp"
  } 2>/dev/null || return 1
  mv -f -- "$tmp" "$waiters_dir/$thread.json" 2>/dev/null
}
release_check_at=-100
# Called before the job holds anything and from every wait loop, so a job that is
# already waiting for a slot or the Android lane when a release is armed never starts
# under it either. Rate-limited to one systemctl call every 15 s.
wait_out_release() {
  ((SECONDS - release_check_at >= 15)) || return 0
  release_check_at=$SECONDS
  release_armed || return 0
  if in_agent_turn; then
    if note_waiting_chat; then
      cat >&2 <<'EOF'
heavy-job: an hbots release is armed and waiting for every bot turn to go quiet. Nothing was started.
heavy-job: this chat is noted and is woken automatically when the release is live, rolled back or stopped. Run the same command again then. (For a delegated task, the chat that gave out the task is woken and continues it.)
heavy-job: end your turn now, or carry on with work that needs no heavy job. Do not start a wait loop, a Monitor or a retry routine: any wait holds the release up.
EOF
      exit 75
    fi
    cat >&2 <<'EOF'
heavy-job: an hbots release is armed and waiting for every bot turn to go quiet. Nothing was started.
heavy-job: waiting here would keep your turn busy and the release could never land (deadlock), so this job exits 75 instead.
heavy-job: end your turn now, or carry on with work that needs no heavy job. Do not sleep and retry in this turn; that blocks the release the same way.
heavy-job: run the same command again after the release notice says live or rolled back.
EOF
    exit 75
  fi
  echo 'heavy-job: an hbots release is armed and waiting for idle; new jobs wait until it lands.' >&2
  while release_armed; do
    ((SECONDS < deadline)) || exit 75
    remaining=$((deadline - SECONDS))
    ((remaining > 30)) && remaining=30
    sleep "$remaining"
  done
  release_check_at=$SECONDS
}
wait_out_release
# 0b. An android job takes the Android lane before a slot, so waiting for the lane
#     never holds a slot or the release gate.
take_android
# 1. A slot first: a job that cannot get one holds nothing, so it cannot keep a
#    release from starting.
until try_slots; do
  print_holders
  ((SECONDS < deadline)) || exit 75
  wait_out_release
  remaining=$((deadline - SECONDS))
  ((remaining > 15)) && remaining=15
  sleep "$remaining"
done
# 2. Then the shared release gate. The runner takes it exclusively for the
#    activation window, so every job (both slots) waits it out.
exec 8<>"$main"
while ! flock -s -n 8; do
  ((SECONDS < deadline)) || exit 75
  printf 'heavy-job: waiting for the release gate; holder: ' >&2
  cat "$main" >&2 || true
  remaining=$((deadline - SECONDS))
  ((remaining > 15)) && remaining=15
  if flock -s -w "$remaining" 8; then break; fi
done
label=${label//$'\n'/ }
printf 'pid=%s started=%s label=%s cwd=%s slot=%s lane=%s\n' "$$" "$(date -Is)" "$label" "$PWD" "${lock##*-}" "$lane" > "$lock"
export HBOTS_HEAVY_JOB_HELD=1
# nice -n is relative; setpriority makes the inherited nice value exactly 10.
prio=(ionice -c 3 python3 -c 'import os,sys; os.setpriority(os.PRIO_PROCESS,0,10); os.execvp(sys.argv[1],sys.argv[1:])')
# A memory scope of its own. MemoryHigh softens the job past 7G so the live server
# keeps its pages. MemoryMax and MemorySwapMax are the hard ceiling: past 8G RAM
# plus 8G swap the kernel kills the job inside this scope, so a runaway build or
# emulator cannot push the box to 90% swap and take hbots with it. A Gradle APK
# build fits these defaults. On the 31 GB laptop with 62 GB swap, four jobs at the
# swap cap use about half the swap, and no extra slot starts under the free-RAM
# floor. Any cap accepts off, which restores the old behaviour; MemoryHigh=off
# also runs without a scope at all.
# No core dumps from jobs (21 Dec 2026, hbots 1.68.11 rollback): a test that crashes a Chromium tab
# on purpose waited 2-3 min for systemd-coredump and timed out. HEAVY_JOB_CORE=1 keeps the dumps.
[[ ${HEAVY_JOB_CORE:-} == 1 ]] || ulimit -c 0
# --expand-environment=no: systemd-run would otherwise rewrite $$ and $VAR in the job's arguments.
high=${HEAVY_JOB_MEMORY_HIGH:-7G}
max=${HEAVY_JOB_MEMORY_MAX:-8G}
swap=${HEAVY_JOB_SWAP_MAX:-8G}
# Optional hard CPU cap for the whole scope, as systemd's CPUQuota (700% is 7 cores).
cpu_quota=${HEAVY_JOB_CPU_QUOTA:-off}
size_re='^(off|[1-9][0-9]*[KMG])$'
[[ "$cpu_quota" =~ ^(off|[1-9][0-9]*%)$ ]] || { echo 'HEAVY_JOB_CPU_QUOTA must be off or a percentage such as 700%.' >&2; exit 2; }
[[ "$high" =~ $size_re ]] || { echo 'HEAVY_JOB_MEMORY_HIGH must be off or a size such as 6G.' >&2; exit 2; }
[[ "$max" =~ $size_re ]] || { echo 'HEAVY_JOB_MEMORY_MAX must be off or a size such as 6G.' >&2; exit 2; }
[[ "$swap" =~ $size_re ]] || { echo 'HEAVY_JOB_SWAP_MAX must be off or a size such as 4G.' >&2; exit 2; }
if [[ "$high" != off ]]; then
  if systemd-run --user --scope --quiet --collect true 2>/dev/null; then
    printf 'heavy-job: nice 10, ionice idle, MemoryHigh %s, MemoryMax %s, MemorySwapMax %s%s, lane %s :: %s\n' "$high" "$max" "$swap" "$([[ $cpu_quota == off ]] || printf ', CPUQuota %s' "$cpu_quota")" "$lane" "$label" >&2
    caps=(-p MemoryHigh="$high" -p CPUWeight=20)
    [[ "$cpu_quota" == off ]] || caps+=(-p CPUQuota="$cpu_quota")
    [[ "$max" == off ]] || caps+=(-p MemoryMax="$max")
    [[ "$swap" == off ]] || caps+=(-p MemorySwapMax="$swap")
    exec systemd-run --user --scope --quiet --collect --expand-environment=no "${caps[@]}" \
      --unit="heavy-job-$$" -- "${prio[@]}" "$@"
  fi
  echo 'heavy-job: systemd-run --user unavailable; running without a memory scope.' >&2
fi
printf 'heavy-job: nice 10, ionice idle :: %s\n' "$label" >&2
exec "${prio[@]}" "$@"
