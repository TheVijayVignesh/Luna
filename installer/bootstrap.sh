#!/usr/bin/env bash
# installer/bootstrap.sh — idempotent state-driven installer
#
# Re-run any time to recover. Each step is gated; only completed steps are skipped.

set -Eeuo pipefail

SRC="$(cd "$(dirname "$0")"/.. && pwd)"
STATE="${ASSISTANT_HOME:-$HOME/.assistant}/install.json"
PYTHON_BIN="${PYTHON_BIN:-python3}"

step() { printf '\033[1;36m▶\033[0m %s\n' "$*"; }
ok()   { printf '\033[1;32m✔\033[0m %s\n' "$*"; }
err()  { printf '\033[1;31m✘\033[0m %s\n' "$*" 1>&2; }

# ----- state file helpers (no jq dep for portability) -----
ensure_state() {
  mkdir -p "$(dirname "$STATE")"
  if [ ! -f "$STATE" ]; then
    echo '{"steps":{}}' > "$STATE"
  fi
}

mark_done() {
  "$PYTHON_BIN" - "$STATE" "$1" <<'PY'
import json, sys
path, key = sys.argv[1], sys.argv[2]
with open(path) as f:
    data = json.load(f)
data.setdefault("steps", {})[key] = True
with open(path, "w") as f:
    json.dump(data, f, indent=2)
PY
}

is_done() {
  "$PYTHON_BIN" - "$STATE" "$1" <<'PY'
import json, sys
path, key = sys.argv[1], sys.argv[2]
try:
    with open(path) as f:
        data = json.load(f)
except (OSError, json.JSONDecodeError):
    sys.exit(1)
sys.exit(0 if data.get("steps", {}).get(key) else 1)
PY
}

# ----- step: detect -----
detect() {
  step "Detecting platform"
  if [[ "$(uname -s)" != "Darwin" ]]; then
    err "macOS required (this script refuses to run on $(uname -s))."
    exit 1
  fi
  if [[ "$(uname -m)" != "arm64" ]]; then
    err "Apple Silicon (arm64) required; found $(uname -m)."
    exit 1
  fi
  ok "macOS $(sw_vers -productVersion) on $(uname -m)"
}

# ----- step: brew -----
brew_install() {
  step "Installing Homebrew + packages"
  if ! command -v brew >/dev/null 2>&1; then
    /bin/bash -c "$(curl -fsSL https://raw.githubusercontent.com/Homebrew/install/HEAD/install.sh)"
    eval "$(/opt/homebrew/bin/brew shellenv 2>/dev/null || true)"
  fi
  brew bundle --file "$SRC/installer/Brewfile" --no-upgrade
  ok "Homebrew packages installed"
}

# ----- step: toolchains -----
toolchains() {
  step "Verifying toolchains"
  : "${HOMEBREW_PREFIX:=/opt/homebrew}"
  export PATH="$HOMEBREW_PREFIX/bin:$HOME/.cargo/bin:$HOME/.local/bin:$PATH"

  missing=()
  for c in brew node uv cargo rustc swift xcode-select; do
    if ! command -v "$c" >/dev/null 2>&1; then
      missing+=("$c")
    fi
  done
  if [ ${#missing[@]} -gt 0 ]; then
    err "Missing toolchains: ${missing[*]}"
    exit 1
  fi
  ok "All toolchains present"
}

# ----- step: brain sync -----
brain_sync() {
  step "Syncing Python brain"
  (cd "$SRC/apps/brain" && uv sync --frozen)
}

# ----- step: shell install -----
shell_install() {
  step "Installing shell dependencies"
  (cd "$SRC/apps/shell" && npm ci)
}

# ----- step: shell fetch (cargo) -----
shell_fetch() {
  step "Fetching Rust dependencies"
  (cd "$SRC/apps/shell/src-tauri" && cargo fetch)
}

# ----- step: audio bridge build -----
audio_bridge_build() {
  step "Building Swift audio bridge"
  (cd "$SRC/apps/audio-bridge" && swift build)
}

# ----- step: permissions -----
permissions() {
  step "Requesting macOS permissions"
  "$SRC/installer/postinstall.sh"
}

# ----- step: verify -----
verify() {
  step "Running smoke test"
  "$SRC/scripts/smoke-test.sh"
}

# ----- gate -----
gate() {
  local name="$1"
  local fn="$2"
  if is_done "$name"; then
    ok "step $name (already done) skipped"
  else
    "$fn"
    mark_done "$name"
  fi
}

main() {
  ensure_state

  if [ "${1:-}" = "--verify" ]; then
    step "Verifying install state"
    for k in platform brew toolchains brain.sync shell.install shell.fetch audio.bridge permissions verify; do
      if is_done "$k"; then
        ok "$k"
      else
        err "$k not done; run: $0"
        exit 1
      fi
    done
    step "All steps green."
    exit 0
  fi

  gate platform      detect
  gate brew          brew_install
  gate toolchains    toolchains
  gate brain.sync    brain_sync
  gate shell.install shell_install
  gate shell.fetch   shell_fetch
  # audio bridge and permissions are Phase 1+/2; gated to do-nothing stubs for now
  # so the installer's --verify can be exercised end-to-end in Phase 0.
  if [ ! -f "$SRC/apps/audio-bridge/Sources/AudioBridge/main.swift" ]; then
    : # not yet written; ignore
  else
    gate audio.bridge audio_bridge_build
  fi
  if [ -x "$SRC/installer/postinstall.sh" ]; then
    gate permissions  permissions
  fi
  gate verify        verify

  ok "Install complete. Run: cd $SRC && ./scripts/dev.sh"
}

main "$@"
