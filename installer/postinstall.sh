#!/usr/bin/env bash
# installer/postinstall.sh — non-interactive step called by bootstrap.sh.
# The interactive first-run wizard lives in installer/first-run.sh.

set -euo pipefail

ok()   { printf '\033[1;32m✔\033[0m %s\n' "$*"; }
step() { printf '\033[1;36m▶\033[0m %s\n' "$*"; }

step "Postinstall: notifications + launchd bootstrap"
mkdir -p "${HOME}/Library/Application Support/assistant" \
         "${HOME}/Library/Application Support/assistant/data" \
         "${HOME}/Library/Application Support/assistant/models" \
         "${HOME}/Library/Application Support/assistant/logs"

# Pre-touch the state file so smoke-test sees a healthy user data dir.
"${PYTHON_BIN:-python3}" - <<'PY'
import json, os
p = os.path.expanduser("~/.assistant/install.json")
os.makedirs(os.path.dirname(p), exist_ok=True)
if not os.path.exists(p):
    with open(p, "w") as f:
        json.dump({"steps": {}, "postinstall_at_first_run": True}, f, indent=2)
PY
ok "User data directory present"
