# User Guide — what's in Phase 0

Phase 0 is the runnable scaffold. It establishes:

- The Tauri 2 desktop shell (floating HUD-style panel).
- The Python brain process that the shell supervises.
- A single IPC contract (`Hello`) over a Unix socket the shell owns.
- An `AgentBackend` Protocol with one v0.1 implementation
  (`ClaudeCodeBackend`); nothing else imports from the vendor SDK.
- The state-driven installer (`installer/bootstrap.sh`).
- CI lint/test/smoke gating.

What it deliberately does **not** yet do:

- Wake word detection, speech-to-text, voice activity detection (Phase 1).
- Live LLM turns wired to Claude Code via `claude-agent-sdk` (Phase 2).
- Memory stores (episodic, semantic, knowledge) — schemas defined, stores
  not yet implemented (Phase 2).
- Text-to-speech, avatar render, lip-sync (Phases 3 + 4).
- Screen capture + OCR (Phase 5).
- MCP server registry, plugin discovery, Skills (Phase 6).

## What you see on day one

After `./installer/bootstrap.sh && ./scripts/dev.sh`:

1. A 280×360 floating panel on the right side of your screen.
2. The panel is borderless, transparent, vibrancy-on, and floats above all
   other windows.
3. It has a small `Assistant` label and a coloured status dot.
4. Every second the panel pings the brain (`Hello{world:"ping"}`) and
   shows the round-trip latency in ms.
5. If you drag the panel, the drag works through Tauri's native mechanism.

If something is wrong:

- The brain didn't boot → status dot is amber, ping fails.
- The brain crashed → status dot turns red on the next heartbeat.
- The shell can't talk to the brain → the panel shows `disconnected`.

All logs land in `~/.assistant/logs/brain.jsonl` (JSON) and to stderr while
dev mode is running.

## Verified so far

```bash
# Python brain unit tests
cd apps/brain && uv run pytest tests/ -q
# 3 passed

# End-to-end smoke (brain subprocess + IPC echo)
bash scripts/smoke-test.sh
# ✔ IPC protocol round-trip
# ✔ AgentBackend factory returns ClaudeCodeBackend
# ✔ Brain IPC echo round-trip
# ✔ Smoke test complete.

# Tauri shell type-check (Rust)
cd apps/shell/src-tauri && cargo check
# (runs to clean once icons are populated)
```

## Where Phase 1 starts

Phase 1 adds `apps/audio-bridge/` (a Swift sidecar that owns the mic,
VAD, wake word, and WhisperKit). The Phase 0 brain's `voice/` package is
intentionally empty — it gets filled in during Phase 1 alongside the Swift
package.

The IPC contract in `apps/brain/src/assistant/ipc/protocol.py` will grow
new message types (`stt_partial`, `stt_final`, `vad_state`, etc.) without
breaking the existing `Hello`/`Ping`/`Pong`/`Error` envelope.
