# T3 Code Fork (`skywalker512/t3code`)

This fork of [pingdotgg/t3code](https://github.com/pingdotgg/t3code) provides a self-controlled macOS Apple Silicon (`arm64`) desktop build with Kiro adapter improvements.

## What's Different from Upstream

1. **Kiro adapter fixes**:
   - Lists Kiro skills and commands in `$` and `/` menus (rewriting leading `$skill` to `/skill`).
   - Learns reasoning effort levels dynamically from live Kiro sessions and adds missing models (`claude-sonnet-5.6`, `claude-haiku-5.5`, `fable-5.2`, `grok-4.7`, `amazon-ergo`) to the fallback table; waits for late effort advertisement before applying effort.
   - Displays Kiro context window usage and auto-compaction threshold in Thread details (right-click Thread details → enable **Context window**).
2. **Self-controlled desktop updates**:
   - Keeps the standard app identity (`com.t3tools.t3code`, `~/.t3`, `~/Library/Application Support/t3code-v2`) so it replaces the official app in place without losing existing threads or settings.
   - Builds with `T3CODE_DESKTOP_UPDATE_REPOSITORY` set to this fork so `app-update.yml`, release notes links, and startup recovery all point exclusively to this repository's Releases—upstream releases will not overwrite it.
   - Includes the public T3 Connect client config (`relay.t3.codes` / Clerk publishable key) so T3 Connect remote access, Tailscale Serve, and SSH environments keep working out of the box (overridable via env/vars).
3. **Standalone Fork Release Workflow**:
   - `.github/workflows/fork-release-desktop.yml` builds and publishes macOS `arm64` artifacts (`.dmg`, `.zip`, `.blockmap`, `latest-mac.yml`, `SHA256SUMS`) on standard GitHub `macos-15` runners without requiring upstream Blacksmith runners.

## Installing (macOS Apple Silicon)

1. Download `T3-Code-<version>-arm64.dmg` from this repository's **Releases** page and drag **T3 Code (Beta).app** to `/Applications`.
2. If the release is ad-hoc signed (no Apple Developer ID certificate configured), run once to clear macOS quarantine:
   ```bash
   xattr -cr "/Applications/T3 Code (Beta).app"
   ```
3. Existing sessions in `~/.t3` work immediately with no migration.

> **Note on macOS in-app auto-update:** Ad-hoc signed macOS builds can check this repository for new releases, but Squirrel.Mac requires a Developer ID signature to apply in-place updates. To upgrade an ad-hoc build, download the new `.dmg` from Releases. To enable signed & notarized in-place updates, configure the optional Apple signing secrets (`CSC_LINK`, `CSC_KEY_PASSWORD`, `APPLE_API_KEY`, `APPLE_API_KEY_ID`, `APPLE_API_ISSUER`, `MACOS_PROVISIONING_PROFILE`) and `APPLE_TEAM_ID` repository variable.

## Cutting a New Release

### Fast Local Publish on Apple Silicon Mac (Recommended)

GitHub's free `macos-15` runner pool can queue during peak hours. Build, smoke-test, and publish directly from an Apple Silicon Mac:

```bash
scripts/publish-fork-macos-local.sh
# Or specify an explicit semver version / dry-run:
scripts/publish-fork-macos-local.sh --version 0.1.20
scripts/publish-fork-macos-local.sh --dry-run
```

If `~/.t3/t3code-signing.keychain-db` and `~/.t3/t3code-signing.pass` exist, the script automatically re-signs the packaged app inside-out with `scripts/sign-fork-macos-local.sh` so its Designated Requirement stays pinned to the persistent local certificate across upgrades. On a new Mac, trust that public certificate for `codeSign` once so macOS Keychain honors **Always Allow** across versions:

```bash
security find-certificate -c "T3 Code Fork Local Signing" -p ~/.t3/t3code-signing.keychain-db > /tmp/t3-local-signing.cer
security add-trusted-cert -r trustRoot -p codeSign -k ~/Library/Keychains/login.keychain-db /tmp/t3-local-signing.cer
rm -f /tmp/t3-local-signing.cer
```

### GitHub Actions Release (Backup)

Trigger the GitHub Actions workflow manually:

```bash
gh workflow run fork-release-desktop.yml -R skywalker512/t3code
# Or specify an explicit semver version:
gh workflow run fork-release-desktop.yml -R skywalker512/t3code -f version=0.1.20
```

## Syncing with Upstream

Keep upstream workflows untouched so rebasing stays clean:

```bash
git fetch upstream
git rebase upstream/main
```
