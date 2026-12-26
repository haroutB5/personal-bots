#!/usr/bin/env bash
# check-repack-drift.sh: builds this checkout twice, repacked and with Gradle from a clean prebuild,
# and compares the two APKs entry by entry. For a nightly run, under heavy-job.sh like
# build-android.sh and with the same environment. An unexplained difference writes <store>/OFF, and
# from then on every build is a Gradle build until someone has looked and deleted that file.
# Exit 0: equal, or nothing to compare. 1: drift, now or from an earlier run: the repack is off. Other: a build broke.
set -euo pipefail
app=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
export HBOTS_REPACK_STORE=${HBOTS_REPACK_STORE:-$HOME/.cache/hbots/android-base}
if [[ -e $HBOTS_REPACK_STORE/OFF ]]; then
  echo "repack-drift: repacking is still off, look at $HBOTS_REPACK_STORE/OFF and delete it"
  exit 1
fi
work=$(mktemp -d "${TMPDIR:-/var/tmp}/hbots-drift.XXXXXX")
trap 'rm -f -- "$work"/*; rmdir -- "$work"' EXIT

HBOTS_APK_OUT=$work/repacked.apk HBOTS_REPACK=only bash "$app/scripts/build-android.sh" | tee "$work/log" || {
  grep -q '^build-android: no repack' "$work/log" || exit 2
  echo "repack-drift: nothing to compare, this checkout cannot be repacked"
  exit 0
}
base=$(sed -n 's/^repack: base is \([0-9.]*\) at .*/\1/p' "$work/log")
HBOTS_REPACK=off HBOTS_PREBUILD=always bash "$app/scripts/build-android.sh"
gradle=$app/android/app/build/outputs/apk/release/app-release.apk
if node "$app/scripts/repackApk.ts" compare "$gradle" "$work/repacked.apk" --base-version "$base" >"$work/diff"; then
  cat "$work/diff"
  echo "repack-drift: the repacked APK is the Gradle APK but for the version in BuildConfig"
  exit 0
fi
cat "$work/diff"
cat "$work/diff" >"$HBOTS_REPACK_STORE/OFF"
echo "repack-drift: DRIFT. Repacking is off until $HBOTS_REPACK_STORE/OFF is deleted"
exit 1
