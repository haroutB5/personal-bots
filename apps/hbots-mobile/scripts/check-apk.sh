#!/usr/bin/env bash
# check-apk.sh <apk> <bundle source map>: every check a release APK must pass, whichever way it was
# made (Gradle or repack). Its own process, so `set -e` holds even when the caller tests the result.
# Read only. Prints the apk=, apk-sha256= and signer-sha256= lines.
set -euo pipefail
apk=${1:?apk} map=${2:?bundle source map}
app_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
fail() {
  echo "build-android: $*" >&2
  exit 1
}

[[ -f $apk ]] || fail "no APK at $apk"
[[ -f $map ]] || fail "no bundle source map at $map"
node "$app_dir/scripts/check-bundle-duplicates.ts" "$map"

sdk=$ANDROID_HOME
apksigner=$(find "$sdk/build-tools" -mindepth 2 -maxdepth 2 -name apksigner -type f | sort -V | tail -n 1)
[[ -x $apksigner ]] || fail "apksigner not found under $sdk/build-tools"

signers=$("$apksigner" verify --print-certs "$apk" |
  sed -n 's/^Signer #\([0-9]*\) certificate SHA-256 digest: \(.*\)$/\1 \2/p')
[[ $(printf '%s\n' "$signers" | grep -c .) == 1 ]] || fail "expected one signer, got: $signers"
digest=$(printf '%s\n' "$signers" | cut -d' ' -f2)
pin=$(tr -d '[:space:]' <"$app_dir/release-cert.sha256")
[[ $digest == "$pin" ]] || fail "signer $digest does not match release-cert.sha256"

node "$app_dir/scripts/verify-apk.mjs" "$apk"

abis=$(unzip -Z1 "$apk" | sed -n 's|^lib/\([^/]*\)/.*|\1|p' | sort -u)
[[ $abis == "arm64-v8a" ]] || fail "expected only arm64-v8a, got: ${abis:-none}"

echo "apk=$apk"
echo "apk-bytes=$(stat -c %s "$apk")"
echo "apk-sha256=$(sha256sum "$apk" | cut -d' ' -f1)"
echo "signer-sha256=$digest"
