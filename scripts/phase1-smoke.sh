#!/usr/bin/env bash
# scripts/phase1-smoke.sh — Phase 1 end-to-end verification.
#
# Spins up:
#  • a Python fake Swift audio bridge that BINDs the audio socket and emits
#    VadState/WakeWord/SttPartial/SttFinal events down the wire.
#  • the brain (single asyncio) which owns the Tauri IPC socket and
#    connects OUT to the Swift bridge for audio events.
#  • a Tauri-shell subscriber connected to the brain that records every
#    fanned-out event.
#
# Verifies all four audio event types appear on the Tauri-shell subscriber
# after the brain has published them on the publisher bus.

set -euo pipefail

SRC="$(cd "$(dirname "$0")"/.. && pwd)"
TMP_DIR="$(mktemp -d)"
LOG_FILE="$TMP_DIR/brain.jsonl"
FAKE_BRIDGE_LOG="$TMP_DIR/fake-bridge.log"

export ASSISTANT_IPC_SOCK="$TMP_DIR/assistant.sock"
export ASSISTANT_AUDIO_SOCK="$TMP_DIR/assistant-audio.sock"

step() { printf '\033[1;36m▶\033[0m %s\n' "$*"; }
ok()   { printf '\033[1;32m✔\033[0m %s\n' "$*"; }
err()  { printf '\033[1;31m✘\033[0m %s\n' "$*" 1>&2; }

cleanup() {
  set +e
  for v in "${BRAIN_PID:-}" "${FAKE_PID:-}" "${SUB_PID:-}"; do
    [ -n "$v" ] && kill "$v" 2>/dev/null || true
  done
  if [ "${DEBUG_KEEP_TMP:-0}" = "1" ]; then
    echo "(DEBUG_KEEP_TMP=1 — leaving $TMP_DIR intact for inspection)"
    return
  fi
  rm -rf "$TMP_DIR" 2>/dev/null || true
}
trap cleanup EXIT

step "Phase 1 smoke — audio events flow brain ↔ shell subscriber"

# 1. Run the fake Swift bridge (Python, binds audio socket).
step "Start fake Swift bridge"
python3 - "$ASSISTANT_AUDIO_SOCK" > "$FAKE_BRIDGE_LOG" 2>&1 <<'PY' &
import asyncio, json, socket, struct, sys, uuid

audio_sock = sys.argv[1]

async def main():
    server = await asyncio.start_unix_server(lambda r, w: handle(r, w), path=audio_sock)
    print(f"fake-bridge listening on {audio_sock}", flush=True)
    async with server:
        await server.serve_forever()

async def handle(reader, writer):
    while True:
        body = await read_frame(reader)
        msg = json.loads(body)
        if msg.get("type") != "hello":
            # Acknowledge any non-hello and continue.
            ack = json.dumps({"id": "ack", "type": "pong", "ts_ms": 0}).encode()
            writer.write(struct.pack(">I", len(ack)))
            writer.write(ack)
            await writer.drain()
            continue
        # Hello handshake: ack it.
        ack = json.dumps({"id": "ack", "type": "hello", "world": msg.get("world"), "ts_ms": 0}).encode()
        writer.write(struct.pack(">I", len(ack)))
        writer.write(ack)
        await writer.drain()

        # Now wait a bit so any subscribers (Tauri-shell subscribers) have
        # time to attach via the brain's IPC server before events land.
        await asyncio.sleep(2.0)

        # Per ADR-018, the bridge forwards each PCM frame as an AudioFrame.
        # Phase 1.1 sends a small batch (~80 ms = 4 frames at 20 ms each)
        # so the brain's wake-word detector has audio to chew on even
        # though the bridge doesn't emit a WakeWord on its own.
        import base64 as _b64
        import struct as _struct
        zeros = _struct.pack("<320f", *([0.0] * 320))
        b64 = _b64.b64encode(zeros).decode("ascii")
        for i in range(4):
            frame_payload = {
                "id": str(uuid.uuid4()),
                "type": "audio_frame",
                "samples_b64": b64,
                "sample_rate_hz": 16000,
                "frame_index": i,
                "stream_id": "main",
                "ts_ms": 0,
            }
            data = json.dumps(frame_payload).encode()
            writer.write(struct.pack(">I", len(data)))
            writer.write(data)
            await writer.drain()
            ack_hdr = await reader.readexactly(4)
            ack_len = struct.unpack(">I", ack_hdr)[0]
            await reader.readexactly(ack_len)

        # Now the structured audio-events the brain should fan out.
        events = [
            {"id": str(uuid.uuid4()), "type": "vad_state", "state": "speech_start",
             "speech_prob": 0.85, "frame_index": 17, "ts_ms": 0},
            {"id": str(uuid.uuid4()), "type": "wake_word", "word": "hey assistant",
             "confidence": 0.93, "model_id": "fake_v0", "ts_ms": 0},
            {"id": str(uuid.uuid4()), "type": "stt_partial", "text": "what's the",
             "language": "en", "utterance_id": "u-42", "ts_ms": 0},
            {"id": str(uuid.uuid4()), "type": "stt_final", "text": "what's the weather in tokyo",
             "language": "en", "utterance_id": "u-42", "audio_path": None, "ts_ms": 0},
            {"id": str(uuid.uuid4()), "type": "vad_state", "state": "speech_end",
             "speech_prob": 0.05, "frame_index": 96, "ts_ms": 0},
        ]
        for event in events:
            data = json.dumps(event).encode()
            writer.write(struct.pack(">I", len(data)))
            writer.write(data)
            await writer.drain()
            ack_hdr = await reader.readexactly(4)
            ack_len = struct.unpack(">I", ack_hdr)[0]
            await reader.readexactly(ack_len)
        writer.close()
        break

async def read_frame(reader):
    hdr = await reader.readexactly(4)
    ln = struct.unpack(">I", hdr)[0]
    return await reader.readexactly(ln)

asyncio.run(main())
PY
FAKE_PID=$!

# 2. Wait for the audio socket to bind.
for _ in $(seq 1 50); do
  [ -S "$ASSISTANT_AUDIO_SOCK" ] && break
  sleep 0.1
done
[ -S "$ASSISTANT_AUDIO_SOCK" ] || { err "fake bridge never bound"; cat "$FAKE_BRIDGE_LOG"; exit 1; }
ok "fake bridge bound $ASSISTANT_AUDIO_SOCK"

# 3. Start the brain.
step "Start brain"
(
  cd "$SRC"
  ASSISTANT_HOME="$TMP_DIR/.assistant" uv run --project apps/brain --quiet python -m assistant > "$LOG_FILE" 2>&1
) &
BRAIN_PID=$!

# 4. Wait for the brain's IPC server to bind.
for _ in $(seq 1 50); do
  [ -S "$ASSISTANT_IPC_SOCK" ] && break
  sleep 0.1
done
[ -S "$ASSISTANT_IPC_SOCK" ] || { err "brain IPC never bound"; cat "$LOG_FILE"; exit 1; }
ok "brain bound $ASSISTANT_IPC_SOCK"

# 5. Open a Tauri-shell subscriber.
step "Open Tauri-shell subscriber"
SUB_LOG="$TMP_DIR/subscriber.log"
python3 - "$ASSISTANT_IPC_SOCK" "$SUB_LOG" <<'PY' &
import json, socket, struct, sys

brain_sock = sys.argv[1]
log_path = sys.argv[2]

s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
s.connect(brain_sock)

# Handshake.
frame = json.dumps({"id": "sub-1", "type": "hello", "world": "phase1", "ts_ms": 0}).encode()
s.sendall(struct.pack(">I", len(frame)) + frame)
ln = struct.unpack(">I", s.recv(4))[0]
s.recv(ln)

with open(log_path, "w") as out:
    while True:
        hdr = s.recv(4)
        if not hdr:
            break
        ln = struct.unpack(">I", hdr)[0]
        body = b""
        while len(body) < ln:
            chunk = s.recv(ln - len(body))
            if not chunk:
                break
            body += chunk
        if not body:
            break
        out.write(body.decode("utf-8") + "\n")
        out.flush()
PY
SUB_PID=$!

# Allow the brain's audio client to connect to the fake bridge + the events to flow.
sleep 2.5

# 6. Verify the subscriber received each event type.
step "Verify subscriber received each audio event type"
# ADR-018: AudioFrame is forwarded PCM that the brain consumes internally
# (the wake-word detector processes it inline). It is NOT fanned out to
# subscribers to avoid flooding the publisher bus. The expected events
# below are the structured ones the brain emits as a result.
EXPECTED="vad_state wake_word stt_partial stt_final"
for expected in $EXPECTED; do
  if ! grep -q "\"type\": \"$expected\"\|\"type\":\"$expected\"" "$SUB_LOG" 2>/dev/null; then
    err "subscriber missed $expected"
    echo "--- subscriber log ---"
    cat "$SUB_LOG" 2>/dev/null || echo "(no log)"
    echo "--- brain log tail ---"
    tail -40 "$LOG_FILE" 2>/dev/null
    exit 1
  fi
done
ok "all four audio event types forwarded to the subscriber"

# 7. Shutdown.
kill $SUB_PID 2>/dev/null || true
kill $BRAIN_PID 2>/dev/null || true
kill $FAKE_PID 2>/dev/null || true
wait 2>/dev/null || true
ok "Phase 1 audio pipeline verified end-to-end"
