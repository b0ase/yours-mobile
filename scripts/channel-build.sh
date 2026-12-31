#!/usr/bin/env bash
# Build one release channel (src/mobile/channel.ts):
#
#   bash scripts/channel-build.sh android-play     → dist/bwallet-<ver>-play.aab (Play) + .apk (testing)
#   bash scripts/channel-build.sh android-direct   → dist/bwallet-<ver>-direct.apk (site download)
#   bash scripts/channel-build.sh ios-store        → dist/bwallet-<ver>-ios-store.xcarchive (App Store)
#   bash scripts/channel-build.sh ios-private      → dist/bwallet-<ver>-ios-private.xcarchive (Ad Hoc / EU)
#   bash scripts/channel-build.sh desktop-mac      → dist/bwalletx-desktop-<ver>-mac.dmg + .app.zip (Tauri, src-tauri/)
#
# desktop-mac signing (all optional; without them the .app/.dmg are unsigned, fine for local testing):
#   APPLE_SIGNING_IDENTITY="Developer ID Application: …"   codesign the app (hardened runtime, Entitlements.plist)
#   APPLE_ID + APPLE_PASSWORD (app-specific) + APPLE_TEAM_ID  notarise and staple (Tauri does both when set)
#   src-tauri/tauri.updater.json (copy tauri.updater.example.json; real minisign pubkey + endpoint) plus
#   TAURI_SIGNING_PRIVATE_KEY[_PASSWORD]                    signed updater artifacts; the app checks that endpoint
#
# INSTALL=1 installs and launches it on every connected target for that platform instead: Android phones and
# emulators (release-signed, so existing data is kept), booted iPhone simulators and USB iPhones (Debug builds).
#
# App IDs: the store channels keep com.bitcoincorp.bwallet ("bWallet"); android-direct is .direct and ios-private is
# .private (kept so existing installs update in place and keep their wallet), both named "bWalletX" with the b+x icon and splash (scripts/gen-bwalletx-mark.sh), so a
# bWalletX build sits beside the store one (separate wallets; restore from the phrase).
# The Android upload key lives outside the repo (~/.yours-mobile/upload-keystore.jks); its password is read from
# the macOS Keychain entry "yours-mobile-android-upload" and never written to disk.
# Afterwards android/ and ios/ hold the default (dev) web build again.
set -euo pipefail
cd "$(dirname "$0")/.."

CH=${1:-}

# Said up front, not after minutes of building (scripts/lib/accountSyncFlag.ts stops every build that doesn't say).
if [[ ${VITE_ACCOUNT_SYNC:-} != 1 && ${VITE_ACCOUNT_SYNC:-} != 0 ]]; then
  echo "✗ set VITE_ACCOUNT_SYNC=1 (or 0 to leave account syncing out on purpose)" >&2
  exit 1
fi

# bWalletX Desktop (macOS): no Capacitor; the web build is build-desktop/ (vite.config.desktop.ts).
if [[ $CH == desktop-mac ]]; then
  VERSION=$(node -p "require('./package.json').version")
  ARGS=(--bundles app,dmg)
  if [[ -f src-tauri/tauri.updater.json ]]; then
    ARGS+=(--config src-tauri/tauri.updater.json)
  fi
  if [[ -z ${APPLE_SIGNING_IDENTITY:-} ]]; then
    echo "▸ no APPLE_SIGNING_IDENTITY: building UNSIGNED (signing and notarisation skipped)"
    # Ad-hoc signature only, so Gatekeeper treats it as a local build.
    export APPLE_SIGNING_IDENTITY=-
  elif [[ -z ${APPLE_ID:-} || -z ${APPLE_PASSWORD:-} || -z ${APPLE_TEAM_ID:-} ]]; then
    echo "▸ signing as $APPLE_SIGNING_IDENTITY; notarisation skipped (APPLE_ID / APPLE_PASSWORD / APPLE_TEAM_ID unset)"
  else
    echo "▸ signing as $APPLE_SIGNING_IDENTITY and notarising"
  fi
  echo "▸ web build (desktop)"
  pnpm build:desktop >/dev/null
  echo "▸ tauri build"
  pnpm tauri build "${ARGS[@]}"
  mkdir -p dist
  B=src-tauri/target/release/bundle
  cp "$B"/dmg/*.dmg "dist/bwalletx-desktop-$VERSION-mac.dmg"
  (cd "$B/macos" && ditto -c -k --keepParent bWalletX.app "$OLDPWD/dist/bwalletx-desktop-$VERSION-mac.app.zip")
  ls -la dist/bwalletx-desktop-"$VERSION"-mac.*
  exit 0
fi

case "$CH" in
  ios-store | android-play) STORE=1 ;;
  ios-private | android-direct) STORE= ;;
  *) echo "usage: $0 <ios-store|ios-private|android-play|android-direct|desktop-mac>" >&2; exit 2 ;;
esac

restore() { pnpm build:mobile >/dev/null && pnpm exec cap sync >/dev/null; }

# retry "<what>" cmd…: up to 3 tries, 5 s apart; on the last failure print the tool's own error.
retry() {
  local what=$1 out
  shift
  for n in 1 2 3; do
    if out=$("$@" 2>&1); then return 0; fi
    [[ $n -lt 3 ]] && sleep 5
  done
  echo "    ✗ $what failed:" >&2
  echo "$out" | grep -iE "error|fail|locked|unable|not" | head -5 >&2
  return 1
}
trap restore EXIT

# Push (FCM): google-services.json is gitignored (public repo); copy it in from the owner's secrets if missing.
GS=$HOME/Secrets/bwalletx-push/google-services.json
[[ -f android/app/google-services.json || ! -f $GS ]] || cp "$GS" android/app/google-services.json

echo "▸ web build ($CH)"
VITE_CHANNEL=$CH VITE_STORE_BUILD=${STORE:+1} pnpm build:mobile >/dev/null
# Store channels: read the built bundle for wording the store edition must not ship (scripts/store-bundle-check.mjs).
# A hit stops the release here, before anything is synced, signed or archived.
# A pass must exit 0 AND print "build-mobile is clean": a checker that silently did nothing must not pass.
if [[ -n $STORE ]]; then
  echo "▸ store bundle check"
  if ! check_out=$(node scripts/store-bundle-check.mjs build-mobile); then
    echo "    ✗ store bundle check failed: $CH not built (fix the gate, or allowlist with a reason)" >&2
    exit 1
  fi
  printf '%s\n' "$check_out"
  if ! grep -q '^store-bundle-check: build-mobile is clean ' <<<"$check_out"; then
    echo "    ✗ store bundle check printed no \"is clean\" line: $CH not built" >&2
    exit 1
  fi
fi
pnpm exec cap sync >/dev/null
mkdir -p dist

if [[ $CH == android-* ]]; then
  FLAVOR=${CH#android-}
  CAP=$(tr '[:lower:]' '[:upper:]' <<<"${FLAVOR:0:1}")${FLAVOR:1}
  APP_ID=com.bitcoincorp.bwallet$([[ $FLAVOR == direct ]] && echo .direct || true)
  VERSION=$(sed -nE 's/.*versionName "([^"]+)".*/\1/p' android/app/build.gradle)
  export JAVA_HOME=${JAVA_HOME:-/opt/homebrew/opt/openjdk@21/libexec/openjdk.jdk/Contents/Home}
  export YOURS_UPLOAD_KEYSTORE=${YOURS_UPLOAD_KEYSTORE:-$HOME/.yours-mobile/upload-keystore.jks}
  YOURS_UPLOAD_PASSWORD=$(security find-generic-password -s yours-mobile-android-upload -a upload -w)
  export YOURS_UPLOAD_PASSWORD

  echo "▸ gradle $FLAVOR release"
  TASKS=("assemble${CAP}Release")
  [[ $FLAVOR == play && -z ${INSTALL:-} ]] && TASKS+=("bundlePlayRelease")
  (cd android && ./gradlew --quiet "${TASKS[@]}")
  APK=android/app/build/outputs/apk/$FLAVOR/release/app-$FLAVOR-release.apk

  # Refuse anything not signed with the upload key.
  APKSIGNER=$(ls -d "$HOME"/Library/Android/sdk/build-tools/*/apksigner | tail -1)
  "$APKSIGNER" verify --print-certs "$APK" | grep -q "Yours Wallet Mobile (unofficial)"

  if [[ -n ${INSTALL:-} ]]; then
    ADB=${ANDROID_HOME:-$HOME/Library/Android/sdk}/platform-tools/adb
    for S in $("$ADB" devices | awk 'NR>1 && $2=="device" {print $1}'); do
      echo "  · $S $("$ADB" -s "$S" install -r "$APK" 2>&1 | tail -1)"
      "$ADB" -s "$S" shell monkey -p "$APP_ID" -c android.intent.category.LAUNCHER 1 >/dev/null 2>&1 \
        || echo "    (couldn't launch: is the device locked?)"
    done
  else
    cp "$APK" "dist/bwallet-$VERSION-$FLAVOR.apk"
    OUT=("bwallet-$VERSION-$FLAVOR.apk")
    if [[ $FLAVOR == play ]]; then
      cp android/app/build/outputs/bundle/playRelease/app-play-release.aab "dist/bwallet-$VERSION-play.aab"
      OUT+=("bwallet-$VERSION-play.aab")
    fi
    (cd dist && shasum -a 256 "${OUT[@]}" >"SHA256SUMS-$FLAVOR")
    echo "built dist/${OUT[*]}"
    cat "dist/SHA256SUMS-$FLAVOR"
  fi
else
  APP_ID=com.bitcoincorp.bwallet
  NAME=bWallet
  ICON=AppIcon
  if [[ $CH == ios-private ]]; then
    APP_ID=${IOS_PRIVATE_APP_ID:-$APP_ID.private}; NAME="bWalletX"; ICON=AppIconX
    # The launch storyboard names the "Splash" image: swap in the b+x splash for this build only.
    SPL=ios/App/App/Assets.xcassets
    cp "$SPL"/SplashX.imageset/*.png "$SPL/Splash.imageset/"
    trap 'git checkout -q -- "$SPL/Splash.imageset"; restore' EXIT
  fi
  TEAM=${DEVELOPMENT_TEAM:-ZQ4NX9NJ89}
  VERSION=$(sed -nE 's/.*MARKETING_VERSION = ([^;]+);.*/\1/p' ios/App/App.xcodeproj/project.pbxproj | head -1)
  OVR=(PRODUCT_BUNDLE_IDENTIFIER="$APP_ID" BWALLET_DISPLAY_NAME="$NAME" BWALLET_CHANNEL="$CH" DEVELOPMENT_TEAM="$TEAM"
    ASSETCATALOG_COMPILER_APPICON_NAME="$ICON")
  # App Store build: iPhone only (no iPad screenshots / review on iPad). ios-private keeps the project's setting.
  [[ $CH == ios-store ]] && OVR+=(TARGETED_DEVICE_FAMILY=1)
  XB=(xcodebuild -project ios/App/App.xcodeproj -scheme App -allowProvisioningUpdates)
  # Full xcodebuild output goes to a log; on failure print its error lines (-quiet can fail silently).
  xb() {
    local log=/tmp/bw-$CH-xcodebuild.log
    if ! "${XB[@]}" "$@" "${OVR[@]}" >"$log" 2>&1; then
      echo "    ✗ xcodebuild failed (full log: $log):" >&2
      grep -E "error:|\*\* (BUILD|ARCHIVE) FAILED|Code ?Sign|provisioning" "$log" | grep -v DVTDeveloperAccount | head -12 >&2
      return 1
    fi
  }

  if [[ -n ${INSTALL:-} ]]; then
    for SIM in $(xcrun simctl list devices booted | grep -oE '[0-9A-F-]{36}'); do
      echo "▸ iOS simulator $SIM"
      xb -configuration Debug -destination "id=$SIM" -derivedDataPath "/tmp/bw-$CH-sim" build
      retry "install on simulator $SIM" xcrun simctl install "$SIM" "/tmp/bw-$CH-sim/Build/Products/Debug-iphonesimulator/App.app"
      retry "launch on simulator $SIM" xcrun simctl launch --terminate-running-process "$SIM" "$APP_ID"
    done
    # No iPhone connected right now is not a failure (under pipefail an empty grep would end the run silently).
    PHONES=$(xcrun devicectl list devices 2>/dev/null | awk '/available \(paired\)|connected/' \
      | grep -oE '[0-9A-F]{8}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{12}|[0-9A-F]{8}-[0-9A-F]{16}' | head -1 || true)
    [[ -z $PHONES ]] && echo "  (no iPhone available: skipped)"
    for DEV in $PHONES; do
      UDID=$(xcrun devicectl device info details --device "$DEV" 2>/dev/null | awk -F': ' 'tolower($0) ~ /udid/ {print $2; exit}' || true)
      [[ -z $UDID ]] && { echo "    ✗ iPhone $DEV dropped out before install (unlock it and retry)"; continue; }
      echo "▸ iPhone $DEV"
      xb -configuration Debug -destination "id=$UDID" -derivedDataPath "/tmp/bw-$CH-dev" build
      # A USB / Wi-Fi iPhone drops out now and then (locked, asleep, tunnel restarting): retry, and say why.
      retry "install on $DEV" xcrun devicectl device install app --device "$DEV" "/tmp/bw-$CH-dev/Build/Products/Debug-iphoneos/App.app"
      retry "launch on $DEV (unlock the iPhone)" xcrun devicectl device process launch --terminate-existing --device "$DEV" "$APP_ID" \
        || echo "    installed; open it on the phone"
    done
  else
    ARCHIVE="dist/bwallet-$VERSION-$CH.xcarchive"
    echo "▸ xcodebuild archive"
    xb -configuration Release -destination 'generic/platform=iOS' -archivePath "$ARCHIVE" archive
    echo "built $ARCHIVE (export from Xcode › Organizer: App Store Connect for ios-store, Ad Hoc for ios-private)"
  fi
fi
