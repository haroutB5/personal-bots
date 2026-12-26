#!/usr/bin/env bash
# Builds the signed arm64 app of a release while its gates run (gate-evidence's GATE_ANDROID_BUILD).
# Usage: apk-arm64.sh HEAVY_JOB WORKTREE OUT_APK
set -euo pipefail
heavy=$1 wt=$2 out=$3
unset NODE_ENV ANDROID_HOME ANDROID_SDK_ROOT JAVA_HOME T3CODE_THREAD_ID "${!T3_ACP_MCP_@}"
# The build script finds its own java: one that is on PATH here is another version.
clean=
IFS=: read -r -a parts <<<"$PATH"
for dir in "${parts[@]}"; do
  case $dir in */java/* | */mise/shims) continue ;; esac
  [[ -x $dir/java ]] && continue
  clean=${clean:+$clean:}$dir
done
export PATH=$clean
HEAVY_JOB_MEMORY_MAX=7G HEAVY_JOB_SWAP_MAX=8G bash "$heavy" --lane android --wait-seconds 3600 \
  --label "hbots ship arm64 apk" --work-dir "$wt" -- bash "$wt/apps/hbots-mobile/scripts/build-android.sh"
cp "$wt/apps/hbots-mobile/android/app/build/outputs/apk/release/app-release.apk" "$out"
