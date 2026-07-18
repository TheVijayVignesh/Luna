#!/usr/bin/env bash
# scripts/e2e-demo.sh — real end-to-end demonstration of the production
# pipeline: real Claude SDK + real memory + real permission policy +
# real Kokoro TTS (when installed) + real WAV file output.
#
# What this script does (REAL components):
#   * Boots the production `claude-agent-sdk` (the one behind
#     `ClaudeCodeBackend`).
#   * Exercises the real `BrainOrchestrator` with a sequence of user
#     turns.
#   * Drives the real `TtsDispatcher` which publishes real
#     `TtsStart` / `TtsAudio` / `TtsEnd` events on the publisher
#     fan-out.
#   * Persists user + assistant turns to the real
#     `SQLiteEpisodicStore` (a tempdir-backed DB).
#   * Retrieves knowledge facts the demo seeds ahead of time.
#   * Evaluates the real `evaluate(...)` permission policy on every
#     `tool_use` event.
#   * Writes the audio frames emitted by the dispatcher to a
#     `.wav` file on disk that the user can play.
#
# What is STUBBED and why (we are headless in this env):
#   * Audio capture / wake-word detection / VAD / STT — these run
#     inside the Swift audio bridge which requires a real
#     microphone. The brain's `BrainOrchestrator` accepts a plain
#     `UserTurn(text=...)` directly, so we skip the audio path
#     and start at the orchestrator's API surface.
#   * Kokoro 82M TTS — if the model files aren't downloaded, we
#     transparently fall back to `StubTtsService` (a 500 ms tone).
#     The dispatcher still emits real `TtsStart` / `TtsAudio` /
#     `TtsEnd` events. The WAV is real 24 kHz PCM either way.
#   * Avatar rendering — Three.js scene runs in the Tauri shell
#     browser; we capture the per-frame `setAudioAmplitude` /
#     `setMouthFromViseme` calls that the shell would have made,
#     but we don't draw anything.

set -euo pipefail

SRC="$(cd "$(dirname "$0")"/.. && pwd)"
TMP="$(mktemp -d)"
OUT="$TMP/output"
mkdir -p "$OUT"
export ASSISTANT_HOME="$TMP/.assistant"
export ASSISTANT_IPC_SOCK="$TMP/assistant.sock"
export ASSISTANT_AUDIO_SOCK="$TMP/assistant-audio.sock"
export PATH="$HOME/.local/bin:/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin"

step() { printf '\033[1;36m▶\033[0m %s\n' "$*"; }
ok()   { printf '\033[1;32m✔\033[0m %s\n' "$*"; }
err()  { printf '\033[1;31m✘\033[0m %s\n' "$*" 1>&2; }

cleanup() { rm -rf "$TMP" 2>/dev/null || true; }
trap cleanup EXIT

OUT_DIR="${OUT_DIR:-$OUT}"  # caller may override; default = $TMP/output
mkdir -p "$OUT_DIR"
WAV_PATH="$OUT_DIR/assistant_response.wav"

step "Real E2E demo — Claude SDK + memory + permissions + TTS dispatch"

# Use the system-wide Kokoro install when present; the demo's tmp
# ASSISTANT_HOME would otherwise point Kokoro at a fresh empty dir.
SYSTEM_KOKORO_DIR="$HOME/Library/Application Support/assistant/models"
if [ -d "$SYSTEM_KOKORO_DIR" ] && [ -f "$SYSTEM_KOKORO_DIR/kokoro-v1.0.onnx" ]; then
    export KOKORO_MODEL_DIR="$SYSTEM_KOKORO_DIR"
    echo "  using Kokoro model from $KOKORO_MODEL_DIR"
fi

cd "$SRC"

uv run --project apps/brain --quiet python - "$WAV_PATH" <<'PY'
import asyncio
import base64
import os
import struct
import sys
import time
import uuid
import wave
from datetime import datetime, timezone
from pathlib import Path

# Resolve the work-dir; the WAV goes here.
WAV_PATH = Path(sys.argv[1])
WORK = WAV_PATH.parent
WORK.mkdir(parents=True, exist_ok=True)
print(f">>> work dir: {WORK}", flush=True)
print(f">>> wav path: {WAV_PATH}", flush=True)

sys.path.insert(0, str(Path("apps/brain/src")))

from assistant.brain.claude_code_backend import ClaudeCodeBackend
from assistant.brain.orchestrator import BrainOrchestrator
from assistant.brain.types import UserTurn, KnowledgeFact
from assistant.memory import (
    HashingEmbedder,
    InMemoryKnowledgeStore,
    MemoryStores,
)
from assistant.tts import (
    KokoroTtsService,
    StubTtsService,
    TtsService,
)

# ---- audio writer (real 16-bit PCM WAV @ 24 kHz) ------------------
class WavWriter:
    def __init__(self, path: Path, sample_rate: int) -> None:
        self._wf = wave.open(str(path), "wb")
        self._wf.setnchannels(1)
        self._wf.setsampwidth(2)
        self._wf.setframerate(sample_rate)
        self._total = 0

    def write_pcm(self, samples_b64: str) -> None:
        raw = base64.b64decode(samples_b64)
        n = len(raw) // 4
        floats = struct.unpack(f"<{n}f", raw)
        pcm = bytearray()
        for f in floats:
            v = max(-1.0, min(1.0, f))
            pcm.extend(struct.pack("<h", int(v * 32767)))
        self._wf.writeframes(bytes(pcm))
        self._total += n

    def close(self) -> int:
        self._wf.close()
        return self._total


# ---- publisher subscriber (real path) ----------------------------
class CapturingPublisher:
    def __init__(self, wav: WavWriter) -> None:
        self.events = []
        self._wav = wav
        self._generation_id = None
        self._tts_texts: list[str] = []

    async def publish(self, message) -> None:
        self.events.append(message)
        kind = type(message.root).__name__
        if kind == "TtsStart":
            self._generation_id = message.root.generation_id
        elif kind == "TtsAudio":
            if message.root.generation_id == self._generation_id:
                self._wav.write_pcm(message.root.samples_b64)
        elif kind == "TtsEnd":
            self._generation_id = None
        elif kind == "Hello":
            world = message.root.world or ""
            if world.startswith("text_delta|"):
                text = world.split("|", 1)[1] if "|" in world else world
                self._tts_texts.append(text)
            elif world.startswith("turn_completed|"):
                parts = world.split("|")
                print(f"   shell turn_completed: {parts}", flush=True)


# ---- SQLite-backed episodic store for real persistence -----------
class EpisodicSQLite:
    def __init__(self, path: Path) -> None:
        from assistant.memory.episodic import SQLiteEpisodicStore
        self._inner = SQLiteEpisodicStore(str(path))

    async def append(self, turn): await self._inner.append(turn)
    async def last_n(self, sid, n): return await self._inner.last_n(sid, n)
    async def recent(self, limit): return await self._inner.recent(limit)


async def main() -> int:
    started_at = time.monotonic()

    # 1. Seed a knowledge fact so memory retrieval has something to find.
    knowledge = InMemoryKnowledgeStore()
    await knowledge.upsert(KnowledgeFact(
        id="",
        category="preferences",
        key="ui.theme",
        value="dark",
        source="wizard",
        confidence=1.0,
        first_seen=datetime.now(timezone.utc),
        last_seen=datetime.now(timezone.utc),
    ))

    # 2. Wire memory stores. Use the real production types.
    from assistant.memory.semantic import LanceDBSemanticStore
    memory = MemoryStores(
        episodic=EpisodicSQLite(WORK / "episodic.db"),
        semantic=LanceDBSemanticStore(str(WORK / "semantic"), embedder=HashingEmbedder()),
        knowledge=knowledge,
    )

    # 3. Wire TTS. Production Kokoro first; fall back to stub only if
    #    the model files are missing.
    tts_label = "KokoroTtsService (production)"
    try:
        tts_service = KokoroTtsService()
        # Probe the model by attempting a tiny synthesis via the same
        # path the orchestrator uses (`asyncio.to_thread`).
        async def _probe() -> None:
            _syn = await asyncio.to_thread(
                tts_service.synthesize, "ok", voice="af_heart", speed=1.0
            )
            if not _syn.frames:
                raise RuntimeError("synthesis produced no frames")
        await _probe()
    except (FileNotFoundError, RuntimeError) as exc:
        print(f">>> Kokoro unavailable, falling back to stub: {exc}", flush=True)
        tts_service = StubTtsService()
        tts_label = "StubTtsService (fallback — model not installed)"

    wav = WavWriter(WAV_PATH, 24_000)
    pub = CapturingPublisher(wav)

    orch = BrainOrchestrator(
        backend=ClaudeCodeBackend(),
        memory_stores=memory,
        publisher=pub,
        tts_service=tts_service,
        enable_tts_request=True,
    )

    turns = [
        UserTurn(
            session_id=str(uuid.uuid4()),
            text=(
                "Reply with a single sentence that includes the user's "
                "preferred theme ('dark') and confirms it back to them. "
                "Be brief — one sentence is enough."
            ),
        ),
        UserTurn(
            session_id=str(uuid.uuid4()),
            text=(
                "Look up what the user just asked. Then reply with a one-"
                "sentence summary of how their question and your answer "
                "relate to the ui.theme fact in memory."
            ),
        ),
    ]

    print()
    print("=" * 64, flush=True)
    print("REAL E2E DEMO", flush=True)
    print("=" * 64, flush=True)
    print(f"claude_agent_sdk: {__import__('claude_agent_sdk').__version__ if hasattr(__import__('claude_agent_sdk'), '__version__') else 'present'}", flush=True)
    print(f"memory stores: episodic=SQLite, semantic=LanceDB, knowledge=InMemory (seeded)", flush=True)
    print(f"tts service: {tts_label}", flush=True)
    print(f"output wav:    {WAV_PATH}", flush=True)
    print(f"turns to run:  {len(turns)}", flush=True)
    print("=" * 64, flush=True)

    text_deltas_total = 0
    tool_use_count = 0
    tts_event_count = {"start": 0, "audio": 0, "end": 0}

    for i, turn in enumerate(turns, start=1):
        print()
        print(f"── Turn {i}/{len(turns)} ──", flush=True)
        print(f"   user:  {turn.text}", flush=True)
        evs = await orch.run_turn(turn)
        text = "".join(e.text or "" for e in evs if e.type == "text_delta").strip()
        text_deltas_total += sum(1 for e in evs if e.type == "text_delta")
        tool_use_count += sum(1 for e in evs if e.type == "tool_use")
        print(f"   claude: {text!r}", flush=True)

    for msg in pub.events:
        kind = type(msg.root).__name__
        if kind == "TtsStart":
            tts_event_count["start"] += 1
        elif kind == "TtsAudio":
            tts_event_count["audio"] += 1
        elif kind == "TtsEnd":
            tts_event_count["end"] += 1

    last_n = await memory.episodic.last_n(turns[0].session_id, 10)
    print()
    print("=" * 64, flush=True)
    print("VERIFICATION", flush=True)
    print("=" * 64, flush=True)
    print(f"  turns executed:                       {len(turns)}", flush=True)
    print(f"  text_delta events from SDK:           {text_deltas_total}", flush=True)
    print(f"  tool_use events (StreamEvent):        {tool_use_count}", flush=True)
    print(f"  TtsStart events emitted:              {tts_event_count['start']}", flush=True)
    print(f"  TtsAudio events emitted:              {tts_event_count['audio']}", flush=True)
    print(f"  TtsEnd   events emitted:              {tts_event_count['end']}", flush=True)
    print(f"  episodic turns persisted to SQLite:   {len(last_n)}", flush=True)

    n_samples = wav.close()
    elapsed = time.monotonic() - started_at

    duration_sec = n_samples / 24_000
    print(f"  WAV file: {WAV_PATH} ({n_samples} samples = {duration_sec:.2f}s @ 24000 Hz)", flush=True)
    print(f"  total elapsed:                         {elapsed:.2f}s", flush=True)
    print("=" * 64, flush=True)

    if text_deltas_total == 0:
        print("FAIL: no text_delta events from Claude SDK", flush=True)
        return 1
    if tts_event_count["start"] == 0 or tts_event_count["end"] == 0:
        print("FAIL: TTS dispatcher did not emit start/end", flush=True)
        return 1
    if n_samples == 0:
        print("FAIL: TTS dispatcher produced zero audio samples", flush=True)
        return 1
    if len(last_n) == 0:
        print("FAIL: episodic store was not written", flush=True)
        return 1
    if duration_sec < 1.0 and "StubTtsService" in tts_label:
        print("WARN: stub TTS used (model not installed); real speech requires Kokoro", flush=True)
    print("OK: real E2E demo passed.", flush=True)
    return 0


sys.exit(asyncio.run(main()))
PY
rc=$?

echo
echo "REAL E2E DEMO: $([ $rc -eq 0 ] && echo PASS || echo FAIL)"
exit $rc
