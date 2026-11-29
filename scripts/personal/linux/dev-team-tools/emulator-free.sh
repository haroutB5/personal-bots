#!/usr/bin/env bash
# Is an Android emulator running? Use this instead of `pgrep -af 'qemu-system|netsimd'`.
#
# Why (Opusito, 23 Nov 2026): Opuser waited for the emulator with
#   while pgrep -f 'qemu-system|netsimd'; do sleep 10; done
# inside a background `bash -c`. The pattern is in that shell's own command line, so
# pgrep always matched the loop itself and it never ended: the bot sat stuck for 57 min
# with no emulator running. A plain `pgrep -af` check run through a tool wrapper shows
# its own wrapper the same way, so "must be empty" was never reliable either.
#
# This matches only processes whose PROGRAM (argv[0]) is an emulator binary, never a
# shell whose arguments mention one, and every wait has a deadline.
#
#   emulator-free.sh               # exit 0 = free; 1 = busy (prints the PIDs)
#   emulator-free.sh --wait 1200   # wait up to 1200 s; exit 0 when free, 3 at the deadline
#
# To RUN an emulator, don't wait with this: use
#   heavy-job.sh --lane android --wait-seconds N --label ... -- <verify command>
# The Android lane already queues for one of two slots (two Gradle builds or emulators at a
# time since 29 Nov 2026, if 8 GB of RAM is free for the second), with a deadline.
set -uo pipefail
wait_s=0
case "${1:-}" in
  --wait) [[ "${2:-}" =~ ^[0-9]+$ ]] || { echo "usage: $0 [--wait SECONDS]" >&2; exit 2; }; wait_s=$2 ;;
  "") ;;
  *) echo "usage: $0 [--wait SECONDS]" >&2; exit 2 ;;
esac

busy() {
  local pid exe name out=""
  for pid in $(ls /proc | grep -E '^[0-9]+$'); do
    [[ $pid == "$$" || $pid == "$BASHPID" ]] && continue
    exe=$( { tr '\0' '\n' < "/proc/$pid/cmdline" | head -1; } 2>/dev/null ) || continue
    name=${exe##*/}
    case $name in
      qemu-system-*|netsimd|emulator|emulator64-*) out+="$pid $exe"$'\n' ;;
    esac
  done
  [[ -n $out ]] && { printf '%s' "$out"; return 0; }
  return 1
}

deadline=$((SECONDS + wait_s))
while list=$(busy); do
  if ((SECONDS >= deadline)); then
    echo "emulator busy:"; printf '%s\n' "$list"
    ((wait_s > 0)) && { echo "emulator-free: still busy after ${wait_s}s, giving up" >&2; exit 3; }
    exit 1
  fi
  sleep 10
done
echo "emulator free"
