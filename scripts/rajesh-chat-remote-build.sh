#!/usr/bin/env bash
# Usage: rajesh-chat-remote-build.sh <version-code> [--publish]
# On rajesh-gb-2, provision a JDK, Android SDK, and Vite+ under /root/rajesh-chat-build.
# Put ktlint and detekt in bin/ and set org.gradle.workers.max=4 in gradle/gradle.properties.
set +x
set -euo pipefail
umask 077

version_code="${1:-}"
publish=()
if [[ "${2:-}" == --publish ]]; then
  publish=(--publish)
fi
if [[ ! "$version_code" =~ ^[1-9][0-9]*$ ]] || (( $# != 1 + ${#publish[@]} )); then
  echo "usage: rajesh-chat-remote-build.sh <version-code> [--publish]" >&2
  exit 1
fi

readonly host=rajesh-gb-2
readonly base=/root/rajesh-chat-build
root="$(git -C "$(dirname "$0")" rev-parse --show-toplevel)"
commit="$(git -C "$root" rev-parse HEAD)"
release_env="$HOME/.config/t3code-chat-signing/release-mac.env"
out="$root/.t3/rajesh-chat/v$version_code"
mkdir -p "$out"
stage="$(mktemp -d "$out/.remote-build.XXXXXX")"
remote_run=

cleanup() {
  if [[ -n "$remote_run" ]]; then
    ssh -nT "$host" "rm -rf -- '$remote_run'" || echo "could not remove remote staging directory" >&2
  fi
  rm -rf "$stage"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

(
  # shellcheck source=/dev/null
  . "$release_env"
  : "${EXPO_PUBLIC_RAJESH_GATEWAY:?}" "${T3CODE_ANDROID_GOOGLE_SERVICES_FILE:?}"
  printf '%s' "$EXPO_PUBLIC_RAJESH_GATEWAY" > "$stage/gateway"
  install -m 600 "$T3CODE_ANDROID_GOOGLE_SERVICES_FILE" "$stage/google-services.json"
)

remote_run="$(ssh -nT "$host" "umask 077; install -d -m 700 '$base/config' && mktemp -d '$base/config/build.XXXXXX'")"
scp -q "$stage/gateway" "$stage/google-services.json" "$host:$remote_run/"
ssh -nT "$host" "umask 077; flock '$base/repo.lock' git init -q '$base/repo'"
git -C "$root" push --progress --no-verify --receive-pack="git -c receive.shallowUpdate=true receive-pack" \
  "$host:$base/repo" "+$commit:refs/heads/rajesh-build"

ssh -T "$host" "bash -s -- '$base' '$remote_run' '$commit' '$version_code'" <<'REMOTE'
set -euo pipefail
umask 077
base="$1"
run="$2"
commit="$3"
version_code="$4"
runner=(nice -n 10)
if command -v ionice >/dev/null; then
  runner+=(ionice -c2 -n7)
fi

exec 9>"$base/build.lock"
flock -n 9 || { echo "another Rajesh chat build is running" >&2; exit 1; }
export HOME="$base/home" VP_HOME="$base/home/.vite-plus"
export JAVA_HOME="$base/jdk" ANDROID_HOME="$base/android-sdk" GRADLE_USER_HOME="$base/gradle"
export PATH="$base/bin:$VP_HOME/bin:$JAVA_HOME/bin:$ANDROID_HOME/platform-tools:/usr/bin:/bin"
export CI=1 RAJESH_CHAT_ABIS=arm64-v8a
cd "$base/repo"
git -c advice.detachedHead=false checkout --force --detach "$commit"

build_dirs() {
  find apps/mobile/modules node_modules/.pnpm -type d \
    \( -name build -o -name .cxx -o -name .gradle -o -name .kotlin \) -prune -print0 | LC_ALL=C sort -z
}

cleanup_build() {
  rm -rf apps/mobile/android apps/mobile/.expo
  if [[ -f "$run/existing-build-dirs" ]]; then
    LC_ALL=C comm -z -13 "$run/existing-build-dirs" <(build_dirs) | xargs -0r rm -rf --
  fi
  git restore -- apps/mobile/package.json
}
trap cleanup_build EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

SECONDS=0
"${runner[@]}" vp env use "$(jq -r '.engines.node' package.json)"
"${runner[@]}" vp install --frozen-lockfile
"${runner[@]}" ./node_modules/.bin/effect-tsgo tsrs --noEmit -p apps/mobile/tsconfig.json
"${runner[@]}" vp test run apps/mobile/src/features/assistant-chat apps/mobile/src/features/updates \
  apps/mobile/src/features/agent-awareness apps/mobile/src/features/layout/workspace
"${runner[@]}" node --test scripts/rajesh-telemetry-receiver.test.mjs
"${runner[@]}" vp run lint:mobile

# Some Gradle projects build inside node_modules. Preserve directories shipped by pnpm.
build_dirs > "$run/existing-build-dirs"
validation_seconds="$SECONDS"
export EXPO_PUBLIC_RAJESH_GATEWAY="$(cat "$run/gateway")"
export T3CODE_ANDROID_GOOGLE_SERVICES_FILE="$run/google-services.json"
"${runner[@]}" scripts/rajesh-chat-release.sh "$version_code" --build-only "$run/app-release.apk"
printf 'Linux build took %s seconds (%s seconds including install and checks)\n' \
  "$((SECONDS - validation_seconds))" "$SECONDS"
REMOTE

scp -q "$host:$remote_run/app-release.apk" "$stage/app-release.apk"
[[ "$(git -C "$root" rev-parse HEAD)" == "$commit" ]] || { echo "HEAD changed during the remote build" >&2; exit 1; }
(
  set -a
  # shellcheck source=/dev/null
  . "$release_env"
  set +a
  # Older Bash versions treat an empty array as unset under nounset.
  "$root/scripts/rajesh-chat-release.sh" "$version_code" --sign-only "$stage/app-release.apk" \
    ${publish[@]+"${publish[@]}"}
)
mv -f "$stage/rajesh-chat-arm64.apk" "$out/rajesh-chat-arm64.apk"
printf 'Signed APK saved to %s\n' "$out/rajesh-chat-arm64.apk"
