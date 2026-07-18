#!/usr/bin/env bash
# scripts/build.sh — produce a notarized .dmg.

set -euo pipefail

SRC="$(cd "$(dirname "$0")"/.. && pwd)"
DIST="$SRC/dist"

cd "$SRC/apps/shell"
npm ci --no-audit --no-fund

(cd src-tauri && cargo build --release)

# Tauri produces a .app under src-tauri/target/release/bundle/macos/.
APP="$SRC/apps/shell/src-tauri/target/release/bundle/macos/assistant.app"
[ -d "$APP" ] || { echo "missing: $APP" >&2; exit 1; }

mkdir -p "$DIST"
DMG="$DIST/assistant-${GITHUB_SHA:-local}-$(date +%Y%m%d).dmg"
hdiutil create -volname "Assistant" -srcfolder "$APP" -ov -format UDZO "$DMG"

echo "Built: $DMG"
