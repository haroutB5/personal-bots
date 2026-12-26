#!/usr/bin/env bash
# Builds the release-signed APK from the laptop keystore. Run it under
# heavy-job.sh. The password is read from the properties file into the
# environment; it is never an argument and never written to the project.
set -euo pipefail
# The same toolchain defaults as the verify skill's build-apk.sh: a bare shell (systemd, a bot
# shell without mise) has no SDK path (Gradle: "SDK location not found") and may have no Java.
export ANDROID_HOME=${ANDROID_HOME:-$HOME/Android/Sdk} ANDROID_SDK_ROOT=${ANDROID_SDK_ROOT:-${ANDROID_HOME:-$HOME/Android/Sdk}}
[[ -n ${JAVA_HOME:-} && -x ${JAVA_HOME:-}/bin/java ]] || export JAVA_HOME=$HOME/.local/share/mise/installs/java/temurin-21
export PATH=$JAVA_HOME/bin:$PATH

app_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
keystore=${HBOTS_KEYSTORE_PATH:-$HOME/.config/hbots-android/hbots-release.jks}
properties=${HBOTS_SIGNING_PROPERTIES:-$HOME/.config/hbots-android/signing.properties}
key_alias=${HBOTS_KEY_ALIAS:-hbots-release}
apk=${HBOTS_APK_OUT:-$app_dir/android/app/build/outputs/apk/release/app-release.apk}

fail() {
  echo "build-android: $*" >&2
  exit 1
}

private_file() {
  local mode
  mode=$(stat -Lc %a "$1")
  (( (8#$mode & 8#077) == 0 )) && (( (8#$mode & 8#400) != 0 ))
}

[[ -f $keystore ]] || fail "keystore missing at $keystore"
[[ -f $properties ]] || fail "signing properties missing at $properties"
private_file "$keystore" || fail "keystore must be owner-only and readable"
private_file "$properties" || fail "signing properties must be owner-only and readable"

store_password=$(sed -n 's/^storePassword=//p' "$properties" | head -n 1 | tr -d '\r')
key_password=$(sed -n 's/^keyPassword=//p' "$properties" | head -n 1 | tr -d '\r')
[[ -n $store_password && -n $key_password ]] ||
  fail "signing properties must set storePassword and keyPassword"

export HBOTS_KEYSTORE_PATH=$keystore
export HBOTS_KEY_ALIAS=$key_alias
export HBOTS_KEYSTORE_TYPE=pkcs12
export HBOTS_KEYSTORE_PASSWORD=$store_password
export HBOTS_KEY_PASSWORD=$key_password
unset store_password key_password

source "$app_dir/scripts/firebase-env.sh"

cd "$app_dir"
source "$app_dir/scripts/android-prepare.sh"
source "$app_dir/scripts/android-build.sh"
pin=$(tr -d '[:space:]' <"$app_dir/release-cert.sha256")

if hbots_repack_on; then
  if hbots_repack "$apk" "$apk.map" "$pin"; then
    echo "build-android: repacked, no Gradle build"
    exit 0
  fi
  base_key=$(hbots_base_key)
fi
[[ ${HBOTS_REPACK:-off} != only ]] || fail "HBOTS_REPACK=only: not running Gradle"

hbots_android_prepare
(cd android && ./gradlew assembleRelease "${hbots_gradle_args[@]}" -PreactNativeArchitectures=arm64-v8a)
bash "$app_dir/scripts/check-apk.sh" "$apk" \
  "$app_dir/android/app/build/generated/sourcemaps/react/release/index.android.bundle.map"
if hbots_repack_on; then hbots_keep_base "$base_key" "$apk" "$pin"; fi
