# Sourced by build-android.sh, from the app dir with the build's environment set.
#
# HBOTS_REPACK=off (default): always Gradle, as before.
# HBOTS_REPACK=auto: when only JS changed since a kept Gradle build, put the new bundle into that
#   build's APK (repack-android.sh, about a minute) instead of running Gradle. Any refusal, error or
#   failed check on the result means a normal Gradle build, whose APK is kept as the next base.
# HBOTS_REPACK=only: as auto, but stop instead of running Gradle (check-repack-drift.sh).
# <store>/OFF, written by check-repack-drift.sh, means off whatever HBOTS_REPACK says.
# HBOTS_REPACK_STORE: where the bases live (default ~/.cache/hbots/android-base). Deleting it is
#   always safe: the next build is a Gradle build.
hbots_repack_store=${HBOTS_REPACK_STORE:-$HOME/.cache/hbots/android-base}

hbots_repack_on() {
  case ${HBOTS_REPACK:-off} in
    off) return 1 ;;
    auto | only) ;;
    *) echo "build-android: HBOTS_REPACK must be off or auto, got '$HBOTS_REPACK'; using off" >&2; return 1 ;;
  esac
  [[ -e $hbots_repack_store/OFF ]] || return 0
  echo "build-android: repacking is off, a drift check failed ($hbots_repack_store/OFF)"
  return 1
}

# hbots_repack <out.apk> <out.map> <signer digest>: 0 when <out.apk> is a checked repack. Never
# stops the build: anything else is a reason, printed, to run Gradle.
hbots_repack() {
  local rc=0
  bash scripts/repack-android.sh "$1" "$2" "$3" || rc=$?
  if ((rc == 10)); then
    echo "build-android: no repack, building with Gradle"
  elif ((rc != 0)); then
    echo "build-android: the repack failed (exit $rc), building with Gradle"
  elif ! bash scripts/check-apk.sh "$1" "$2"; then
    echo "build-android: the repacked APK failed a check, building with Gradle"
    rm -f -- "$1" "$2"
    rc=1
  fi
  return "$rc"
}

# The key of the native inputs before Gradle starts, or nothing when these inputs may not be a base.
hbots_base_key() {
  node scripts/repackApk.ts key || true
}

# hbots_keep_base <key> <apk> <signer digest>: keep a checked Gradle build. Never fails the build.
hbots_keep_base() {
  [[ -n $1 ]] || return 0
  if node scripts/repackApk.ts record --key "$1" --apk "$2" --signer "$3" --store "$hbots_repack_store" \
    --assets android/app/build/generated/res/react/release; then
    echo "build-android: kept this APK as the base for JS-only builds"
  else
    echo "build-android: this APK was not kept as a base"
  fi
}
