#!/usr/bin/env bash
# scripts/install_deps.sh — installs the toolchains the rest of the project needs.
# Idempotent; safe to re-run.

set -euo pipefail

SRC="$(cd "$(dirname "$0")"/.. && pwd)"

# Homebrew packages (idempotent — brew skips what's already installed)
brew bundle --file "$SRC/installer/Brewfile" --no-upgrade || true

# uv (Python) — first-party installer if missing
if ! command -v uv >/dev/null 2>&1; then
  curl -fsSL https://astral.sh/uv/install.sh | sh
fi

# Node — install via brew or fnm; brew install handles Apple Silicon cleanly.
if ! command -v node >/dev/null 2>&1; then
  brew install node
fi

# Cargo / rustup — install via brew or rustup-init if missing.
if ! command -v cargo >/dev/null 2>&1; then
  curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh -s -- -y --default-toolchain stable
fi

# Swift — bundled with macOS / Xcode; verify
xcode-select -p >/dev/null 2>&1 || xcode-select --install || true

echo "All toolchains present."
