#!/usr/bin/env bash
# heavy-job.sh notes a refused chat so the hbots server can wake it (1.68.25).
#
# Nothing live is touched: the "armed release" is a transient unit with a test-only name,
# locks and registrations live in a temp folder, and the "server" is a sleeper started here.
# Every case runs at the same time in its own folder, so the whole test takes seconds.
#
# Usage: heavy-job-release-waiters.test.sh [HEAVY_JOB]
set -euo pipefail
script=${1:-$(cd "$(dirname "$0")/.." && pwd)/heavy-job.sh}
tag=hjwait-$$
tmp=$(mktemp -d "${TMPDIR:-/tmp}/$tag.XXXX")
unit=$tag-release-run-9.9.9.service
sleep 300 & server=$!
cleanup() {
  kill "$server" 2>/dev/null || true
  systemctl --user stop "$unit" 2>/dev/null || true
}
trap cleanup EXIT
systemd-run --user --quiet --collect --unit="${unit%.service}" -- sleep 300

start_ticks() { local s r; s=$(cat "/proc/$1/stat"); read -ra r <<< "${s##*) }"; echo "${r[19]}"; }
world() { mkdir -p "$tmp/$1/release-waiters"; echo "$tmp/$1"; }
announce() { printf '%s %s\n' "$server" "$(start_ticks "$server")" > "$1/release-waiters/.server"; }
# job WORLD THREAD LABEL [ENV...]: one refused job; leaves out, code and maybe ran.
job() {
  local dir=$1 thread=$2 label=$3 code=0; shift 3
  env HEAVY_JOB_BASE="$dir/heavy" HEAVY_JOB_RELEASE_CHECK=1 HEAVY_JOB_RELEASE_UNITS="$tag-release-run-*.service" \
    HEAVY_JOB_RELEASE_WAIT=fail HEAVY_JOB_MEMORY_HIGH=off HEAVY_JOB_SLOTS=1 HEAVY_JOB_MEMFREE_OVERRIDE_GB=64 \
    T3CODE_THREAD_ID="$thread" "$@" bash "$script" --label "$label" --wait-seconds 5 -- \
    sh -c 'touch "$1"' sh "$dir/ran" SECRET_ARGUMENT > "$dir/out" 2>&1 || code=$?
  echo "$code" > "$dir/code"
}
noted=$(world noted); announce "$noted"
label='type"check" $(id) \ apps/web é'
job "$noted" thread-1 "$label" &
again=$(world again); announce "$again"
{ job "$again" thread-1 first; job "$again" thread-1 second; } &
nothread=$(world nothread); announce "$nothread"
job "$nothread" '' plain &
badthread=$(world badthread); announce "$badthread"
job "$badthread" '../../escape' plain &
oldserver=$(world oldserver)
job "$oldserver" thread-1 plain &
deadserver=$(world deadserver); printf '%s 1\n' "$server" > "$deadserver/release-waiters/.server"
job "$deadserver" thread-1 plain &
readonly_=$(world readonly); announce "$readonly_"; chmod 500 "$readonly_/release-waiters"
job "$readonly_" thread-1 plain &
free=$(world free); announce "$free"
job "$free" thread-1 plain HEAVY_JOB_RELEASE_UNITS="$tag-nothing-*.service" &
for p in $(jobs -p); do [[ $p == "$server" ]] || wait "$p"; done
chmod 700 "$readonly_/release-waiters"

pass=0 fail=0
check() { if eval "$2"; then echo "PASS: $1"; pass=$((pass + 1)); else echo "FAIL: $1"; fail=$((fail + 1)); fi; }
files() { find "$1/release-waiters" -mindepth 1 ! -name .server | wc -l; }
old_text() { grep -q 'again after the release notice says live or rolled back' "$1/out" && ! grep -q 'woken automatically' "$1/out"; }
refused() { [[ $(cat "$1/code") == 75 && ! -e $1/ran ]] && grep -q 'Nothing was started' "$1/out"; }

check 'a refused job exits 75, starts nothing and promises the wake-up' \
  'refused "$noted" && grep -q "woken automatically" "$noted/out" && grep -q "Do not start a wait loop, a Monitor or a retry routine" "$noted/out"'
check 'the note is valid JSON with chat, clean label, time and unit' \
  'node -e '\''
    const w = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
    const ok = w.schema === 1 && w.threadId === "thread-1" && w.by === "heavy-job" && w.unit === process.argv[2] &&
      /^type check\W+id\W+apps\/web\W*$/.test(w.label) && !/["\\$()]/.test(w.label) && Math.abs(Date.now() - Date.parse(w.at)) < 60000 &&
      Object.keys(w).length === 6;
    if (!ok) console.log(w);
    process.exit(ok ? 0 : 1)'\'' "$noted/release-waiters/thread-1.json" "$unit"'
check 'no command line in the note, and only its owner can read it' \
  '! grep -rq SECRET_ARGUMENT "$noted/release-waiters" && [[ $(stat -c %a "$noted/release-waiters/thread-1.json") == 600 ]]'
check 'a second refusal replaces the first; no half-written file stays' \
  '[[ $(files "$again") == 1 ]] && grep -q "\"label\":\"second\"" "$again/release-waiters/thread-1.json"'
for w in nothread badthread oldserver deadserver readonly_; do
  check "$w: still exits 75, notes nothing, keeps the old text" 'refused "${!w}" && old_text "${!w}" && [[ $(files "${!w}") == 0 ]]'
done
check 'no path outside the folder was written' '[[ -z $(find "$tmp" -name "*escape*") ]]'
check 'nothing armed: the job runs and nothing is noted' '[[ $(cat "$free/code") == 0 && -e $free/ran && $(files "$free") == 0 ]]'
echo "== $pass passed, $fail failed"
((fail == 0))
