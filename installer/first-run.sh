#!/usr/bin/env bash
# installer/first-run.sh — invoked by the Tauri overlay the first time it launches.
#
# What this does: walks the user through system permission grants (Accessibility,
# Microphone, Screen Recording). Anything that requires credentials (TTS, GitHub
# PAT, OpenAI, Cartesia, etc.) is handled by the in-app wizard, not here.

set -euo pipefail

step() { printf '\033[1;36m▶\033[0m %s\n' "$*"; }
ok()   { printf '\033[1;32m✔\033[0m %s\n' "$*"; }

step "Opening System Settings for Accessibility"
open "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility" || true

step "Opening System Settings for Microphone"
open "x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone" || true

step "Opening System Settings for Screen Recording"
open "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture" || true

cat <<'TXT'

Grant each permission to the assistant processes. Re-run this script any time:

  ./installer/first-run.sh

After granting, return here and press any key to continue.
TXT

read -n 1 -s -r _
ok "Permissions flow finished. Launch the app via ./scripts/dev.sh"
