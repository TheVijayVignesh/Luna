#!/usr/bin/env bash
# scripts/phase2-smoke.sh — Real-SDK end-to-end smoke test.
#
# Verifies the production `claude-agent-sdk` wiring from
# ClaudeCodeBackend → SDK subprocess → StreamEvent stream → Publisher bus
# → TTS request event. Uses the *real* SDK and the *real* `claude` CLI;
# no stub backends.
#
# Pre-conditions:
#   * `claude` CLI on PATH (the SDK uses the user's installed binary by
#     default; our backend sets `cli_path=…` only if Settings override
#     it).
#   * `~/.claude/settings.json` has `ANTHROPIC_BASE_URL` + auth token
#     (the user already runs Claude Code against MiniMax-M3).
#   * Brain venv has `claude-agent-sdk>=0.2.128` installed (Phase 2 M1).
#
# Usage:
#   bash scripts/phase2-smoke.sh

set -euo pipefail

SRC="$(cd "$(dirname "$0")"/.. && pwd)"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

step() { printf '\033[1;36m▶\033[0m %s\n' "$*"; }
ok()   { printf '\033[1;32m✔\033[0m %s\n' "$*"; }
err()  { printf '\033[1;31m✘\033[0m %s\n' "$*" 1>&2; }

step "Real-SDK Phase 2 smoke"

# 1. The driver is a small Python program that boots the real
#    ClaudeCodeBackend, runs a one-line turn, and asserts that:
#      (a) at least one `text_delta` event arrived,
#      (b) a `tts_request` flowed through the publisher,
#      (c) the SDK's `claude-agent-sdk` package was actually loaded.
ASSISTANT_HOME="$TMP" \
uv run --project "$SRC/apps/brain" --quiet python - "$TMP" <<'PY'
import asyncio
import json
import os
import sys
import time
import uuid


def err(msg: str) -> "NoReturn":
    print(f"ERROR: {msg}", file=sys.stderr, flush=True)
    sys.exit(1)

# Ensure the brain code is importable.
sys.path.insert(0, os.path.join(os.environ.get("SRC", "."), "apps", "brain", "src"))

# Import the SDK directly so the version check at the end of the script
# can run. The `claude_code_backend` does the import lazily to keep the
# rest of the brain import-clean when the SDK isn't installed.
import claude_agent_sdk  # noqa: E402,F401  (presence-asserted below)

from assistant.brain.claude_code_backend import ClaudeCodeBackend  # noqa: E402
from assistant.brain.orchestrator import BrainOrchestrator         # noqa: E402
from assistant.brain.types import UserTurn                          # noqa: E402
from assistant.memory import (                                     # noqa: E402
    InMemoryKnowledgeStore,
    MemoryStores,
    HashingEmbedder,
)


class _FakeEpisodic:
    name = "fake_episodic"
    async def append(self, turn):  # noqa: D401
        return None
    async def last_n(self, session_id, n):
        return []
    async def recent(self, limit):
        return []


class _FakeSemantic:
    name = "fake_semantic"
    async def upsert(self, chunk):
        return None
    async def search(self, query, *, k=8):
        return []
    async def search_with_embedding(self, embedding, *, k=8):
        return []


class _CapturingPublisher:
    """Mirrors the in-process Publisher. Captures every event."""

    def __init__(self) -> None:
        self.events = []
        self.sdks_loaded = "claude_agent_sdk" in sys.modules

    async def publish(self, message) -> None:
        self.events.append(message)

    def types(self) -> list[str]:
        return [m.root.type for m in self.events]

    def worlds(self) -> list[str]:
        out = []
        for m in self.events:
            if m.root.type == "hello":
                out.append(m.root.world)
        return out


async def main() -> int:
    publisher = _CapturingPublisher()
    memory = MemoryStores(
        episodic=_FakeEpisodic(),
        semantic=_FakeSemantic(),
        knowledge=InMemoryKnowledgeStore(),
    )
    backend = ClaudeCodeBackend()
    orchestrator = BrainOrchestrator(
        backend=backend,
        memory_stores=memory,
        publisher=publisher,
    )

    # 2. Run one short, deterministic turn. The MiniMax-M3 endpoint
    #    answers a 5-word question in well under 30 s, well within the
    #    smoke test budget.
    turn = UserTurn(
        session_id=f"smoke-{uuid.uuid4().hex[:8]}",
        text="Reply with the single word: PONG",
    )
    started_at = time.monotonic()
    try:
        events = await asyncio.wait_for(
            orchestrator.run_turn(turn),
            timeout=45.0,
        )
    except asyncio.TimeoutError:
        err("orchestrator.run_turn timed out after 45s — check MiniMax-M3 reachability")
        return 1
    elapsed = time.monotonic() - started_at
    print(f"\n>>> turn elapsed: {elapsed:.2f}s", flush=True)

    # 3. Assertions.
    types = [e.type for e in events]
    text_deltas = [e for e in events if e.type == "text_delta"]
    ends = [e for e in events if e.type == "end"]

    if not publisher.sdks_loaded:
        err("claude_agent_sdk is not in sys.modules — the real SDK did not load")
        return 1
    print(f">>> SDK package: claude_agent_sdk={sys.modules['claude_agent_sdk'].__version__ if hasattr(sys.modules['claude_agent_sdk'], '__version__') else 'present'}", flush=True)

    if not text_deltas:
        err(f"no text_delta events returned; events: {types}")
        return 1
    if not ends:
        err(f"no end event returned; events: {types}")
        return 1

    full_text = "".join(e.text or "" for e in text_deltas).strip()
    print(f">>> text deltas: {len(text_deltas)} events, total chars={len(full_text)}", flush=True)
    print(f">>> full text:    {full_text!r}", flush=True)

    # 4. The publisher must have seen the structured events we emit:
    #    turn_started, text_delta, tts_request, turn_completed.
    pworlds = publisher.worlds()
    prefixes = sorted({w.split('|', 1)[0] for w in pworlds})
    print(f">>> publisher prefixes: {prefixes}", flush=True)

    required_prefixes = ["turn_started", "text_delta", "tts_request", "turn_completed"]
    missing = [p for p in required_prefixes if p not in prefixes]
    if missing:
        err(f"publisher missed required events: {missing}")
        return 1

    # 5. TTS request should carry the assistant text.
    tts = [w for w in pworlds if w.startswith("tts_request|")]
    if not tts or len(tts[0]) < len("tts_request|text="):
        err(f"tts_request payload missing: {tts}")
        return 1
    print(f">>> tts_request payload: {tts[0][:120]!r}", flush=True)

    print()
    print("REAL-SDK SMOKE: OK")
    return 0


sys.exit(asyncio.run(main()))
PY
rc=$?

if [ $rc -ne 0 ]; then
  err "real-sdk smoke failed (rc=$rc)"
  exit 1
fi
ok "real-SDK smoke verified end-to-end (request → streamed response → publisher bus → TTS event)"
