#!/usr/bin/env bash
# scripts/smoke-test.sh — end-to-end verification.
#
# Phase 0 exit criteria:
#   1. Python brain starts and binds the IPC socket.
#   2. It responds to a {hello:"world"} roundtrip with an echo.
#   3. Verifies the AgentBackend Protocol wires cleanly with one impl.
#   4. Verifies the IPC Protocol module can serialise/deserialise messages.

set -euo pipefail

SRC="$(cd "$(dirname "$0")"/.. && pwd)"
PYTHON_BIN="${PYTHON_BIN:-python3}"

step() { printf '\033[1;36m▶\033[0m %s\n' "$*"; }
ok()   { printf '\033[1;32m✔\033[0m %s\n' "$*"; }
err()  { printf '\033[1;31m✘\033[0m %s\n' "$*" 1>&2; }

step "Smoke test — Phase 0 exit criteria"

# 1. Protocol round-trip in-process.
(cd "$SRC" && uv run --project apps/brain --quiet python - <<'PY'
import asyncio, json
from assistant.brain.types import Hello
from assistant.ipc.protocol import encode_frame, decode_frame
async def main():
    msg = Hello(id="test", world="test")
    data = encode_frame(msg)
    payload = data[4:]  # strip the 4-byte length prefix
    obj = decode_frame(payload)
    assert obj.root.world == "test", obj
asyncio.run(main())
print("protocol ok")
PY
) || { err "IPC protocol round-trip failed"; exit 1; }
ok "IPC protocol round-trip"

# 2. AgentBackend factory returns the one concrete impl.
(cd "$SRC" && uv run --project apps/brain --quiet python - <<'PY'
from assistant.brain.backend import get_backend
b = get_backend()
assert type(b).__name__ == "ClaudeCodeBackend", type(b).__name__
print("backend factory ok:", type(b).__name__)
PY
) || { err "AgentBackend factory check failed"; exit 1; }
ok "AgentBackend factory returns ClaudeCodeBackend"

# 3. Spawn the brain as a subprocess and exercise a hello over the Unix socket.
TMP_SOCK="$(mktemp -d)/assistant.sock"
(
  cd "$SRC"
  ASSISTANT_IPC_SOCK="$TMP_SOCK" \
  uv run --project apps/brain --quiet python -m assistant &
  BRAIN_PID=$!
  trap 'kill $BRAIN_PID 2>/dev/null || true; rm -rf "$(dirname "$TMP_SOCK")" || true' EXIT
  for _ in $(seq 1 50); do
    [ -S "$TMP_SOCK" ] && break
    sleep 0.1
  done
  if [ ! -S "$TMP_SOCK" ]; then
    err "brain did not bind socket at $TMP_SOCK"
    exit 1
  fi

  "$PYTHON_BIN" - "$TMP_SOCK" <<'PY'
import json, socket, struct, sys, time
sock_path = sys.argv[1]
s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
s.connect(sock_path)
s.settimeout(5.0)
frame = json.dumps({"type": "hello", "id": "1", "world": "world"}).encode()
s.sendall(struct.pack(">I", len(frame)) + frame)
hdr = s.recv(4)
ln = struct.unpack(">I", hdr)[0]
buf = b""
while len(buf) < ln:
    buf += s.recv(ln - len(buf))
reply = json.loads(buf.decode())
assert reply.get("type") == "hello" and reply.get("world") == "world", reply
print("echo ok:", reply)
s.close()
PY
)
ok "Brain IPC echo round-trip"

step "Smoke test complete."
