#!/usr/bin/env bash
# repack-android.sh <out.apk> <out.map> <signer digest>: this checkout's JS in the APK of an earlier
# Gradle build with the same native inputs. Exit 0: <out.apk> is signed and equals its base in
# everything but the bundle, app.config and the version. Exit 10: refused, with the reason. Any
# other exit: it broke. In both cases nothing was written and the caller runs Gradle.
# The caller sets the signing environment (HBOTS_KEYSTORE_PATH and the rest), as for Gradle.
set -euo pipefail
out=$(realpath -m -- "${1:?out.apk}") map=$(realpath -m -- "${2:?out.map}") signer=${3:?signer digest}
app=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
store=${HBOTS_REPACK_STORE:-$HOME/.cache/hbots/android-base}
cd "$app"
start=$(date +%s%N) last=$start
step() {
  local now
  now=$(date +%s%N)
  echo "repack: $1 $(((now - last) / 1000000)) ms"
  last=$now
}
repack() { node scripts/repackApk.ts "$@" --store "$store" --signer "$signer"; }

# Refuse first, before any slow step.
read -r base_version base_apk < <(repack base || echo "refused $?") || true
[[ $base_version != refused ]] || exit "$base_apk"
[[ -n $base_version && -f $base_apk ]] || exit 1
echo "repack: base is $base_version at $base_apk"

work=$(mktemp -d "${TMPDIR:-/var/tmp}/hbots-repack.XXXXXX")
hermes_pid=""
cleanup() {
  [[ -z $hermes_pid ]] || kill "$hermes_pid" 2>/dev/null || true
  rm -rf -- "$work"
}
trap cleanup EXIT

version=$(tr -d '[:space:]' <../../scripts/personal/app-version.txt)
resolve() { node --print "require.resolve('$1', { paths: [require.resolve('$2')] })"; }
cli=$(resolve @expo/cli expo/package.json)
react_native=$(dirname "$(node --print "require.resolve('react-native/package.json')")")
hermesc=$(dirname "$(resolve hermes-compiler/package.json react-native/package.json)")/hermesc/linux64-bin/hermesc
constants=$(dirname "$(resolve expo-constants/package.json expo/package.json)")
entry=$(node -e "require('expo/scripts/resolveAppEntry')" "$app" android absolute)
build_tools=$(find "$ANDROID_HOME/build-tools" -mindepth 1 -maxdepth 1 -type d | sort -V | tail -n 1)
export NODE_ENV=production
node "$constants/scripts/getAppConfig.js" "$app" "$work" android false default >/dev/null
step setup

# bundle <folder> <Metro cache folder> [flag]: the command React Native's Gradle task runs.
bundle() {
  mkdir -p "$1/res" "$2"
  TMPDIR=$2 node "$cli" export:embed --platform android --dev false ${3:+"$3"} --entry-file "$entry" \
    --bundle-output "$1/index.android.bundle" --assets-dest "$1/res" \
    --sourcemap-output "$1/index.android.bundle.packager.map" --minify false >"$1/metro.log" 2>&1 || {
    tail -n 30 "$1/metro.log" >&2
    return 1
  }
}
# The kept Metro cache makes the first bundle take seconds. While hermesc compiles it, Metro bundles
# again with no cache at all, as Gradle does: the two must be the same to the byte, so a stale or
# damaged cache can never ship.
metro_cache=$store/metro
mkdir -p "$work/warm" "$work/cold"
bundle "$work/warm" "$metro_cache"
find "$metro_cache" -type f -mtime +14 -delete
step "metro (kept cache)"

# File names and flags as in Gradle's task, so the bytecode is the same to the byte.
mkdir "$work/hbc"
"$hermesc" -w -emit-binary -max-diagnostic-width=80 -out "$work/hbc/index.android.bundle" \
  "$work/warm/index.android.bundle" -O -output-source-map &
hermes_pid=$!
bundle "$work/cold" "$work/cold-cache" --reset-cache
step "metro (no cache, beside hermesc)"
for file in index.android.bundle index.android.bundle.packager.map; do
  cmp -s "$work/warm/$file" "$work/cold/$file" || {
    echo "repack refused: Metro's kept cache gave another $file than a clean run" >&2
    exit 10
  }
done
wait "$hermes_pid"
hermes_pid=""
step "hermesc (rest)"
node "$react_native/scripts/compose-source-maps.js" "$work/warm/index.android.bundle.packager.map" \
  "$work/hbc/index.android.bundle.map" -o "$work/composed.map"
step "source map"

repack pack --bundle "$work/hbc/index.android.bundle" --app-config "$work/app.config" \
  --assets "$work/cold/res" --version "$version" --out "$work/unaligned.apk"
"$build_tools/zipalign" -P 16 -f 4 "$work/unaligned.apk" "$work/aligned.apk"
"$build_tools/apksigner" sign --ks "$HBOTS_KEYSTORE_PATH" --ks-type "${HBOTS_KEYSTORE_TYPE:-pkcs12}" \
  --ks-key-alias "$HBOTS_KEY_ALIAS" --ks-pass env:HBOTS_KEYSTORE_PASSWORD --key-pass env:HBOTS_KEY_PASSWORD \
  --v1-signing-enabled false --v2-signing-enabled true --v4-signing-enabled false \
  --out "$work/signed.apk" "$work/aligned.apk"
"$build_tools/zipalign" -c -P 16 4 "$work/signed.apk"
repack check --apk "$work/signed.apk"
step "pack, align, sign, check"

mkdir -p "$(dirname -- "$out")" "$(dirname -- "$map")"
cp -- "$work/composed.map" "$map.new" && mv -T -- "$map.new" "$map"
cp -- "$work/signed.apk" "$out.new" && mv -T -- "$out.new" "$out"
echo "repack: done in $((($(date +%s%N) - start) / 1000000)) ms from base $base_version"
