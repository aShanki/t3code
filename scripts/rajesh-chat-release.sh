#!/usr/bin/env bash
#   scripts/rajesh-chat-release.sh <version-code> [--publish]
#   scripts/rajesh-chat-release.sh <version-code> --build-only <unsigned.apk>
#   scripts/rajesh-chat-release.sh <version-code> --sign-only <unsigned.apk> [--publish]
#
# Signing writes rajesh-chat-arm64.apk beside the input APK.
#
# The app updates itself from the release tagged rajesh-chat-v<version-code>, so the code must be
# higher than every published one. The signing key never enters the repository or GitHub:
#   RAJESH_CHAT_SIGN            command run as `$RAJESH_CHAT_SIGN <unsigned.apk> <signed.apk>`
#   EXPO_PUBLIC_RAJESH_GATEWAY  gateway address built into the app
#   ANDROID_HOME                Android SDK with build-tools
#   RAJESH_CHAT_ABIS            optional, defaults to arm64-v8a,x86_64: phones use arm64, and
#                               x86_64 lets an emulator run a release before a phone installs it
#   T3CODE_ANDROID_GOOGLE_SERVICES_FILE
#                               Firebase client config (google-services.json) for this package,
#                               from the project whose service account the gateway sends with.
#                               Without it the build cannot receive push notifications.
set -euo pipefail

# SHA-256 of the release signing certificate. Android refuses updates signed by any other key.
readonly CERTIFICATE=2cdc372dd1052bbd97af97158d0d80ff7e9082da0ba62443cfe8187d860328ff
readonly REPOSITORY=aShanki/t3code

usage() {
  echo "usage: rajesh-chat-release.sh <version-code> [--publish | --build-only <unsigned.apk> | --sign-only <unsigned.apk> [--publish]]" >&2
  exit 1
}

(( $# > 0 )) || usage
version_code="$1"
shift
[[ "$version_code" =~ ^[1-9][0-9]*$ ]] || { echo "version code must be a positive integer" >&2; exit 1; }

mode="${1:-}"
case "$mode" in
  --build-only|--sign-only)
    (( $# >= 2 )) && [[ -n "$2" ]] || usage
    unsigned="$2"
    shift 2
    ;;
  ""|--publish) ;;
  *) usage ;;
esac

publish=false
if [[ "$mode" != --build-only && "${1:-}" == --publish ]]; then
  publish=true
  shift
fi
(( $# == 0 )) || usage

root="$(git -C "$(dirname "$0")" rev-parse --show-toplevel)"
readonly package=tech.ashank.t3code.chat
out="$root/apps/mobile/android/app/build/outputs/apk/release"
tag="rajesh-chat-v$version_code"
commit="$(git -C "$root" rev-parse HEAD)"

: "${ANDROID_HOME:?}"
if [[ "$mode" != --build-only ]]; then
  : "${RAJESH_CHAT_SIGN:?}"
fi
if "$publish"; then
  [[ -z "$(git -C "$root" status --porcelain)" ]] || { echo "commit or stash changes before publishing" >&2; exit 1; }
  grep -q "^$commit" <<<"$(git -C "$root" ls-remote "https://github.com/$REPOSITORY.git")" ||
    { echo "push $commit to $REPOSITORY before publishing" >&2; exit 1; }
fi

build_apk() (
  : "${EXPO_PUBLIC_RAJESH_GATEWAY:?}"
  if "$publish"; then
    [[ -f "${T3CODE_ANDROID_GOOGLE_SERVICES_FILE:-}" ]] ||
      { echo "set T3CODE_ANDROID_GOOGLE_SERVICES_FILE: a published build must receive push" >&2; exit 1; }
  fi

  # Public T3 Connect identifiers, the same ones official builds use.
  set -a
  # shellcheck source=/dev/null
  . "$root/.env.example"
  set +a
  export APP_VARIANT=production NODE_ENV=production EXPO_NO_GIT_STATUS=1
  export T3CODE_FORK_ANDROID_PACKAGE="$package"
  export T3CODE_FORK_SCHEME=t3code-chat
  export T3CODE_FORK_ANDROID_VERSION_CODE="$version_code"
  export T3CODE_MOBILE_UPDATES_ENABLED=0

  cd "$root/apps/mobile"
  node_modules/.bin/expo prebuild --clean --platform android --no-install
  cd android

  # Expo configures release builds with its debug signing key by default.
  cat > unsigned.gradle <<'GRADLE'
gradle.beforeProject { project ->
    project.pluginManager.withPlugin("com.android.application") {
        project.androidComponents.finalizeDsl { android ->
            android.buildTypes.getByName("release").signingConfig = null
        }
    }
}
GRADLE
  # Legacy packaging compresses the native libraries, which halves the download.
  ./gradlew --init-script unsigned.gradle assembleRelease \
    "-PreactNativeArchitectures=${RAJESH_CHAT_ABIS:-arm64-v8a,x86_64}" -Pexpo.useLegacyPackaging=true
)

if [[ "$mode" != --sign-only ]]; then
  build_apk
  if [[ "$mode" == --build-only ]]; then
    cp "$out/app-release-unsigned.apk" "$unsigned"
    exit 0
  fi
  unsigned="$out/app-release-unsigned.apk"
fi

[[ -f "$unsigned" ]] || { echo "unsigned APK does not exist" >&2; exit 1; }
# Installed apps look for this exact asset name, whichever ABIs the build holds.
apk="$(dirname "$unsigned")/rajesh-chat-arm64.apk"
[[ ! "$unsigned" -ef "$apk" ]] || { echo "use a different name for the unsigned APK" >&2; exit 1; }
signing_dir="$(mktemp -d "$(dirname "$apk")/.rajesh-sign.XXXXXX")"
trap 'rm -rf "$signing_dir"' EXIT
candidate="$signing_dir/rajesh-chat-arm64.apk"
"$RAJESH_CHAT_SIGN" "$unsigned" "$candidate"

build_tools="$(find "$ANDROID_HOME/build-tools/" -mindepth 1 -maxdepth 1 | sort -V | tail -1)"
# Captured first so grep -q can stop reading early without triggering pipefail.
certificates="$("$build_tools/apksigner" verify --print-certs "$candidate")"
badging="$("$build_tools/aapt2" dump badging "$candidate")"
grep -q "certificate SHA-256 digest: $CERTIFICATE" <<<"$certificates" ||
  { echo "the APK is not signed with the release certificate" >&2; exit 1; }
grep -q "package: name='$package' versionCode='$version_code'" <<<"$badging" ||
  { echo "the APK does not carry version code $version_code" >&2; exit 1; }
mv -f "$candidate" "$apk"
if command -v sha256sum >/dev/null; then
  sha256sum "$apk"
else
  shasum -a 256 "$apk"
fi

if "$publish"; then
  gh release create "$tag" "$apk" --repo "$REPOSITORY" --target "$commit" --title "Rajesh chat $version_code" \
    --notes "Signed Android build of this fork. The app checks this release, its SHA-256 and its signing certificate before offering the update."
fi
