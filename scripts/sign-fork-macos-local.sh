#!/usr/bin/env bash
set -euo pipefail

# Inside-out macOS code signer for local self-signed T3 Code fork builds.
# Keeps Designated Requirement stable across versions (bound to cert root hash
# + bundle identifier) so macOS TCC permissions and Keychain entries persist
# across upgrades instead of re-prompting on every ad-hoc cdhash change.

APP_PATH="${1:?Usage: scripts/sign-fork-macos-local.sh <path/to/App.app>}"
KC="${T3CODE_LOCAL_SIGN_KEYCHAIN:-$HOME/.t3/t3code-signing.keychain-db}"
PASS_FILE="${T3CODE_LOCAL_SIGN_PASS_FILE:-$HOME/.t3/t3code-signing.pass}"

if [[ ! -d "$APP_PATH" ]]; then
  echo "App bundle not found: $APP_PATH" >&2
  exit 1
fi
if [[ ! -f "$KC" || ! -f "$PASS_FILE" ]]; then
  echo "Local signing keychain or password file missing ($KC)." >&2
  exit 1
fi

KC_PASS="$(cat "$PASS_FILE")"
security unlock-keychain -p "$KC_PASS" "$KC"

IDENTITY="${T3CODE_LOCAL_SIGN_IDENTITY:-}"
if [[ -z "$IDENTITY" ]]; then
  IDENTITY="$(security find-identity -p codesigning "$KC" | awk '/1\)/ {print $2; exit}')"
fi
if [[ -z "$IDENTITY" ]]; then
  echo "No code signing identity found in $KC" >&2
  exit 1
fi

echo "==> Signing $APP_PATH with local identity $IDENTITY"

sign_target() {
  codesign --force --sign "$IDENTITY" --keychain "$KC" --timestamp=none "$1"
}

# 1. Sign all nested Mach-O binaries (.dylib, .so, .node, and Mach-O executables) inside Contents/.
while IFS= read -r -d '' file; do
  if file -b "$file" 2>/dev/null | grep -q "Mach-O"; then
    sign_target "$file"
  fi
done < <(find "$APP_PATH/Contents" -type f ! -path "*.app/Contents/MacOS/*" -print0)

# 2. Sign nested .app and .framework bundles from deepest to shallowest.
while IFS= read -r bundle; do
  [[ -n "$bundle" ]] && sign_target "$bundle"
done < <(
  find "$APP_PATH/Contents" \( -name "*.app" -o -name "*.framework" -o -name "*.xpc" \) -print \
    | awk '{ print length, $0 }' | sort -rn | cut -d' ' -f2-
)

# 3. Sign the outer .app bundle last.
sign_target "$APP_PATH"

echo "==> Verifying signature & Designated Requirement"
codesign --verify --deep --strict "$APP_PATH"
codesign -dr - "$APP_PATH"
