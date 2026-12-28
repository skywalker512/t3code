#!/usr/bin/env bash
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$REPO_ROOT"

REPO="skywalker512/t3code"
VERSION=""
PRERELEASE=false
DRY_RUN=false
SKIP_SMOKE=false
SIGNED=false
LOCAL_SIGNED=false

usage() {
  cat <<'EOF'
Usage: scripts/publish-fork-macos-local.sh [options]

Build, verify, and publish a macOS arm64 desktop release to the fork GitHub Release locally.

Options:
  --version <X.Y.Z>   Release semver (default: auto-increment patch over package.json and latest release)
  --repo <owner/repo> Target GitHub repository (default: skywalker512/t3code)
  --prerelease        Mark GitHub Release as prerelease
  --signed            Pass --signed to build-desktop-artifact (requires Developer ID + notarization env)
  --skip-smoke        Skip launching the packaged DMG with smoke-desktop-app.ts
  --dry-run           Build and verify locally without publishing a GitHub Release
  -h, --help          Show this help
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --version)
      VERSION="${2:?--version requires a value}"
      shift 2
      ;;
    --repo)
      REPO="${2:?--repo requires a value}"
      shift 2
      ;;
    --prerelease)
      PRERELEASE=true
      shift
      ;;
    --signed)
      SIGNED=true
      shift
      ;;
    --skip-smoke)
      SKIP_SMOKE=true
      shift
      ;;
    --dry-run)
      DRY_RUN=true
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "Unknown option: $1" >&2
      usage >&2
      exit 1
      ;;
  esac
done

if [[ "$(uname -s)" != "Darwin" || "$(uname -m)" != "arm64" ]]; then
  echo "This script must run on an Apple Silicon Mac (Darwin arm64)." >&2
  exit 1
fi

if [[ "$DRY_RUN" != "true" ]] && [[ -n "$(git status --porcelain)" ]]; then
  echo "Working tree is not clean. Commit or stash changes before publishing (or pass --dry-run)." >&2
  exit 1
fi

# Resolve Node 26.x required by package.json engines.
REQUIRED_NODE="$(jq -r '.engines.node' package.json)"
CURRENT_NODE_MAJOR="$(node -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0)"
if [[ "$CURRENT_NODE_MAJOR" -ge 26 ]]; then
  NODE_BIN="$(command -v node)"
else
  NODE_BIN="$(npm exec -y --package="node@${REQUIRED_NODE}" -- node -p process.execPath)"
fi
export PATH="$(dirname "$NODE_BIN"):$REPO_ROOT/node_modules/.bin:$PATH"

# Avoid regional mirror sync gaps (e.g. gt@12.0.0 missing on npmmirror) during staged prod install.
export npm_config_registry="${npm_config_registry:-https://registry.npmjs.org/}"
export T3CODE_DESKTOP_UPDATE_REPOSITORY="$REPO"
export T3CODE_TELEMETRY_CHANNEL="dev"
# Public client-side T3 Connect config (same public values shipped in official builds; overridable via env).
export T3CODE_RELAY_URL="${T3CODE_RELAY_URL:-https://relay.t3.codes}"
export T3CODE_CLERK_PUBLISHABLE_KEY="${T3CODE_CLERK_PUBLISHABLE_KEY:-pk_live_Y2xlcmsudDMuY29kZXMk}"
export T3CODE_CLERK_JWT_TEMPLATE="${T3CODE_CLERK_JWT_TEMPLATE:-t3-relay}"
export T3CODE_CLERK_CLI_OAUTH_CLIENT_ID="${T3CODE_CLERK_CLI_OAUTH_CLIENT_ID:-hzxSgY2cH10sDU2r}"

if [[ -z "$VERSION" ]]; then
  base_version="$(jq -r '.version' apps/desktop/package.json)"
  latest_tag="$(gh release list -R "$REPO" --limit 50 --json tagName --jq '[.[].tagName | select(test("^v[0-9]+\\.[0-9]+\\.[0-9]+$"))][0] // ""' 2>/dev/null || true)"
  candidate="$base_version"
  if [[ -n "$latest_tag" ]]; then
    latest_ver="${latest_tag#v}"
    candidate="$(printf '%s\n%s\n' "$base_version" "$latest_ver" | sort -V | tail -n 1)"
  fi
  IFS='.' read -r major minor patch <<< "$candidate"
  VERSION="${major}.${minor}.$((patch + 1))"
else
  VERSION="${VERSION#v}"
fi

if [[ ! "$VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
  echo "Version must be plain semver X.Y.Z (got '$VERSION')." >&2
  exit 1
fi

TAG="v${VERSION}"
COMMIT_SHA="$(git rev-parse HEAD)"

if [[ "$DRY_RUN" != "true" ]] && gh release view "$TAG" -R "$REPO" >/dev/null 2>&1; then
  echo "Release $TAG already exists in $REPO. Pass a newer --version." >&2
  exit 1
fi

OUT_DIR="$REPO_ROOT/release/fork-mac-arm64-${VERSION}"
PUBLISH_DIR="$OUT_DIR/publish"
rm -rf "$OUT_DIR"
mkdir -p "$OUT_DIR"

echo "==> Building T3 Code ${TAG} (macOS arm64) for update repo ${REPO} (commit ${COMMIT_SHA:0:10})"

build_args=(
  --platform mac
  --target dmg
  --arch arm64
  --build-version "$VERSION"
  --output-dir "$OUT_DIR"
  --verbose
)
if [[ "$SIGNED" == "true" ]]; then
  build_args+=(--signed)
fi

vp run dist:desktop:artifact "${build_args[@]}"

LOCAL_SIGN_KC="${T3CODE_LOCAL_SIGN_KEYCHAIN:-$HOME/.t3/t3code-signing.keychain-db}"
LOCAL_SIGN_PASS="${T3CODE_LOCAL_SIGN_PASS_FILE:-$HOME/.t3/t3code-signing.pass}"
if [[ "$SIGNED" != "true" && -f "$LOCAL_SIGN_KC" && -f "$LOCAL_SIGN_PASS" && -x "$REPO_ROOT/scripts/sign-fork-macos-local.sh" ]]; then
  echo "==> Re-signing packaged app with persistent local certificate ($LOCAL_SIGN_KC)"
  ZIP_FILE="$(ls "$OUT_DIR"/*.zip | head -n 1)"
  DMG_FILE_ORIG="$(ls "$OUT_DIR"/*.dmg | head -n 1)"
  RESIGN_DIR="$(mktemp -d "${TMPDIR:-/tmp}/t3-fork-resign.XXXXXXXX")"
  ditto -xk "$ZIP_FILE" "$RESIGN_DIR"
  RESIGN_APP="$(ls -d "$RESIGN_DIR"/*.app | head -n 1)"
  "$REPO_ROOT/scripts/sign-fork-macos-local.sh" "$RESIGN_APP"
  LOCAL_SIGNED=true

  # Repack .zip and .dmg with the locally signed .app
  rm -f "$ZIP_FILE" "${ZIP_FILE}.blockmap" "$DMG_FILE_ORIG" "${DMG_FILE_ORIG}.blockmap"
  ditto -c -k --sequesterRsrc --keepParent "$RESIGN_APP" "$ZIP_FILE"
  DMG_STAGE="$RESIGN_DIR/dmg-stage"
  mkdir -p "$DMG_STAGE"
  ln -s /Applications "$DMG_STAGE/Applications"
  mv "$RESIGN_APP" "$DMG_STAGE/"
  hdiutil create -volname "T3 Code (Beta) ${VERSION}" -srcfolder "$DMG_STAGE" -ov -format UDZO "$DMG_FILE_ORIG" >/dev/null
  rm -rf "$RESIGN_DIR"

  # Refresh sha512 and size in latest-mac.yml to match re-packed .zip / .dmg
  if [[ -f "$OUT_DIR/latest-mac.yml" ]]; then
    python3 - "$OUT_DIR/latest-mac.yml" "$ZIP_FILE" "$DMG_FILE_ORIG" <<'PY'
import sys, pathlib, hashlib, base64, re
yml_path, zip_path, dmg_path = map(pathlib.Path, sys.argv[1:4])
text = yml_path.read_text()
def sha512_b64(p):
    return base64.b64encode(hashlib.sha512(p.read_bytes()).digest()).decode()
def update_entry(txt, fname, p):
    sha = sha512_b64(p)
    sz = p.stat().st_size
    pat = re.compile(rf'(- url: {re.escape(fname)}\n\s+sha512: )[^\n]+(\n\s+size: )\d+')
    txt = pat.sub(rf'\g<1>{sha}\g<2>{sz}', txt)
    if fname.endswith('.zip'):
        txt = re.sub(r'(^sha512: )[^\n]+', rf'\g<1>{sha}', txt, flags=re.M)
    return txt
text = update_entry(text, zip_path.name, zip_path)
text = update_entry(text, dmg_path.name, dmg_path)
yml_path.write_text(text)
PY
  fi
fi

echo "==> Verifying app-update.yml inside packaged DMG"
MOUNT_DIR="$(mktemp -d "${TMPDIR:-/tmp}/t3-fork-dmg.XXXXXXXX")"
cleanup_mount() {
  hdiutil detach "$MOUNT_DIR" -force >/dev/null 2>&1 || true
  rmdir "$MOUNT_DIR" >/dev/null 2>&1 || true
}
trap cleanup_mount EXIT

DMG_FILE="$(ls "$OUT_DIR"/*.dmg | head -n 1)"
hdiutil attach -nobrowse -readonly -mountpoint "$MOUNT_DIR" "$DMG_FILE"
APP_BUNDLE="$(ls -d "$MOUNT_DIR"/*.app | head -n 1)"
UPDATE_YML="$APP_BUNDLE/Contents/Resources/app-update.yml"

if [[ ! -f "$UPDATE_YML" ]]; then
  echo "Missing $UPDATE_YML inside packaged app." >&2
  exit 1
fi

cat "$UPDATE_YML"
EXPECTED_OWNER="${REPO%%/*}"
EXPECTED_REPO="${REPO#*/}"
grep -qE "^provider:\s*github$" "$UPDATE_YML"
grep -qE "^owner:\s*${EXPECTED_OWNER}$" "$UPDATE_YML"
grep -qE "^repo:\s*${EXPECTED_REPO}$" "$UPDATE_YML"

echo "==> Verifying T3 Connect config inside packaged app.asar"
ASAR_FILE="$APP_BUNDLE/Contents/Resources/app.asar"
if [[ -n "${T3CODE_RELAY_URL:-}" ]] && ! grep -aFq "$T3CODE_RELAY_URL" "$ASAR_FILE"; then
  echo "Expected T3CODE_RELAY_URL ($T3CODE_RELAY_URL) to be baked into $ASAR_FILE." >&2
  exit 1
fi
if [[ -n "${T3CODE_CLERK_PUBLISHABLE_KEY:-}" ]] && ! grep -aFq "$T3CODE_CLERK_PUBLISHABLE_KEY" "$ASAR_FILE"; then
  echo "Expected T3CODE_CLERK_PUBLISHABLE_KEY to be baked into $ASAR_FILE." >&2
  exit 1
fi

if [[ "$SKIP_SMOKE" != "true" ]]; then
  echo "==> Running desktop launch smoke check"
  EXECUTABLE="$(/usr/libexec/PlistBuddy -c "Print :CFBundleExecutable" "$APP_BUNDLE/Contents/Info.plist")"
  if ! node scripts/smoke-desktop-app.ts \
    --artifacts-dir "$OUT_DIR/launch-check" \
    --executable "$APP_BUNDLE/Contents/MacOS/$EXECUTABLE"; then
    if pgrep -f "T3 Code \(Beta\).app" >/dev/null 2>&1; then
      echo "Hint: Another T3 Code (Beta).app instance is currently running and holds the Electron single-instance lock (exit 130). Quit it first or re-run with --skip-smoke." >&2
    fi
    exit 1
  fi
fi

cleanup_mount
trap - EXIT

mkdir -p "$PUBLISH_DIR"
shopt -s nullglob
for pattern in "$OUT_DIR"/*.dmg "$OUT_DIR"/*.zip "$OUT_DIR"/*.blockmap "$OUT_DIR"/latest-mac.yml; do
  for file in $pattern; do
    cp "$file" "$PUBLISH_DIR/"
  done
done

if [[ ! -f "$PUBLISH_DIR/latest-mac.yml" ]]; then
  echo "Missing $PUBLISH_DIR/latest-mac.yml" >&2
  exit 1
fi

(cd "$PUBLISH_DIR" && shasum -a 256 *.dmg *.zip > SHA256SUMS)
echo "==> Release assets ready in $PUBLISH_DIR:"
ls -lh "$PUBLISH_DIR"
cat "$PUBLISH_DIR/SHA256SUMS"

if [[ "$DRY_RUN" == "true" ]]; then
  echo "==> Dry run complete; skipped GitHub Release creation."
  exit 0
fi

NOTES_FILE="$OUT_DIR/release-notes.md"
{
  echo "## T3 Code Fork Desktop (${TAG} — macOS Apple Silicon)"
  echo ""
  echo "Self-controlled desktop build from \`${REPO}\` (commit \`${COMMIT_SHA:0:10}\`)."
  echo ""
  echo "### Highlights"
  echo "- Update feed points exclusively to \`${REPO}\` (upstream \`pingdotgg/t3code\` will not overwrite this build)."
  echo "- Includes Kiro adapter fixes: skill menu (\`$\` / \`/\`), dynamic reasoning effort levels (including \`claude-sonnet-5.6\`), and context window usage."
  echo ""
  echo "### Install (macOS arm64)"
  echo "1. Download \`T3-Code-${VERSION}-arm64.dmg\` and drag **T3 Code (Beta).app** into \`/Applications\`."
  if [[ "$SIGNED" != "true" && "$LOCAL_SIGNED" == "true" ]]; then
    echo "2. This release is signed with the fork's **persistent local signing certificate** (not Apple Developer ID notarized). If downloaded via a browser, clear quarantine once before opening:"
    echo '   ```bash'
    echo '   xattr -cr "/Applications/T3 Code (Beta).app"'
    echo '   ```'
    echo "3. To keep macOS Keychain (\`t3code Safe Storage\`) from re-prompting across upgrades, trust the local signing certificate for \`codeSign\` once in \`login.keychain-db\` and click **Always Allow** once on first launch."
    echo ""
    echo "> **Note on in-app auto-updates (macOS):** This app checks \`${REPO}\` for updates. Squirrel.Mac requires an Apple Developer ID signature for in-place updates; download the latest \`.dmg\` from this Releases page (or install from the local build) to upgrade."
  elif [[ "$SIGNED" != "true" ]]; then
    echo "2. Because this release is **ad-hoc signed** (no Apple Developer ID certificate configured), clear the quarantine attribute once before opening:"
    echo '   ```bash'
    echo '   xattr -cr "/Applications/T3 Code (Beta).app"'
    echo '   ```'
    echo ""
    echo "> **Note on in-app auto-updates (macOS):** This app checks \`${REPO}\` for updates. Until an Apple Developer ID signing certificate is configured, macOS Squirrel.Mac will reject ad-hoc signed in-place updates; download the latest \`.dmg\` from this Releases page to upgrade."
  fi
} > "$NOTES_FILE"

release_args=(
  "$TAG"
  "$PUBLISH_DIR"/*
  -R "$REPO"
  --target "$COMMIT_SHA"
  --title "T3 Code ${TAG} (macOS arm64)"
  --notes-file "$NOTES_FILE"
)
if [[ "$PRERELEASE" == "true" ]]; then
  release_args+=(--prerelease)
else
  release_args+=(--latest)
fi

echo "==> Publishing GitHub Release ${TAG} to ${REPO}"
gh release create "${release_args[@]}"
