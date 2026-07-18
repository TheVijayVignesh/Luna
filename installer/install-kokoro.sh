#!/usr/bin/env bash
# installer/install-kokoro.sh — fetch the Kokoro 82M ONNX model and the
# voices file, place them where `assistant.brain.tts.KokoroTtsService`
# looks by default.
#
# Run once after `installer/bootstrap.sh`:
#
#   ./installer/install-kokoro.sh
#
# Idempotent: skips any file that's already present and matches the
# expected size within 1 %.
#
# Default install location: `~/Library/Application Support/assistant/models/`
# (overridable via `KOKORO_MODEL_DIR`).
#
# Sources (Apache-2.0, Kokoro by hexgrad; ONNX port by thewh1teagle):
#   https://github.com/thewh1teagle/kokoro-onnx/releases/tag/model-files-v1.0

set -euo pipefail

DEST="${KOKORO_MODEL_DIR:-$HOME/Library/Application Support/assistant/models}"
mkdir -p "$DEST"

MODEL_NAME="kokoro-v1.0.onnx"
VOICES_NAME="voices-v1.0.bin"
RELEASE="https://github.com/thewh1teagle/kokoro-onnx/releases/download/model-files-v1.0"

step() { printf '\033[1;36m▶\033[0m %s\n' "$*"; }
ok()   { printf '\033[1;32m✔\033[0m %s\n' "$*"; }
err()  { printf '\033[1;31m✘\033[0m %s\n' "$*" 1>&2; }

check_size() {
    local f="$1" expected="$2"
    if [ -f "$f" ]; then
        local actual
        actual=$(stat -f%z "$f" 2>/dev/null || stat -c%s "$f" 2>/dev/null)
        if [ -n "$expected" ] && [ -n "$actual" ]; then
            local diff_pct=$(( 100 * (actual - expected) / expected ))
            if [ "$diff_pct" -lt 1 ] && [ "$diff_pct" -gt -1 ]; then
                return 0  # within 1 %
            fi
            printf "  expected %s, got %s (%s%%)\n" "$expected" "$actual" "$diff_pct"
        fi
    fi
    return 1
}

download() {
    local url="$1" dest="$2"
    step "Downloading $(basename "$dest")"
    curl -fL --retry 3 --connect-timeout 30 -o "$dest" "$url"
    ok "  $(stat -f%z "$dest" 2>/dev/null || stat -c%s "$dest") bytes"
}

step "Installing Kokoro 82M ONNX model into $DEST"

if check_size "$DEST/$MODEL_NAME" 310000000; then
    ok "  $MODEL_NAME already present and size matches"
else
    download "$RELEASE/$MODEL_NAME" "$DEST/$MODEL_NAME"
fi

if check_size "$DEST/$VOICES_NAME" 28000000; then
    ok "  $VOICES_NAME already present and size matches"
else
    download "$RELEASE/$VOICES_NAME" "$DEST/$VOICES_NAME"
fi

step "Listing installed models"
ls -la "$DEST" | grep -E "(\.onnx|\.bin)$" || true
ok "Kokoro install complete at $DEST"
echo
echo "  $DEST/$MODEL_NAME"
echo "  $DEST/$VOICES_NAME"
echo
ok "Restart the brain to pick up the new model:"
echo "    pkill -f 'python -m assistant' || true"
