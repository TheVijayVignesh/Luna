#!/usr/bin/env bash
# scripts/dev.sh — Tauri dev mode for Phase 0.
#
# Spins up:
#  • the Python brain in the foreground (Ctrl-C to stop)
#  • the Tauri shell via `npm run tauri dev`
#
# Logs land in ~/.assistant/logs/{brain,tauri,jsonl}.

set -euo pipefail

SRC="$(cd "$(dirname "$0")"/.. && pwd)"
export ASSISTANT_HOME="${ASSISTANT_HOME:-$HOME/.assistant}"
mkdir -p "$ASSISTANT_HOME/logs"

cd "$SRC/apps/shell"
exec npm run tauri -- dev
