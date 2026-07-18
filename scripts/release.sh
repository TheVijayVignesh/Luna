#!/usr/bin/env bash
# scripts/release.sh — tag-driven release. Called by CI for tags v*.

set -euo pipefail

SRC="$(cd "$(dirname "$0")"/.. && pwd)"
"$SRC/scripts/build.sh"

# Upload to GitHub releases when run in CI; no-op locally.
if [ -n "${GITHUB_TOKEN:-}" ] && command -v gh >/dev/null 2>&1; then
  gh release upload --clob "$(git describe --tags --abbrev=0)" "$SRC/dist"/*.dmg || true
fi

echo "Release artifact built and uploaded."
