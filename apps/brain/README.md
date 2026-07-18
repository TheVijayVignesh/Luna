# Python Brain (`apps/brain`)

## Purpose

The brain is the single asyncio process that owns the companion's
intelligence: the reasoning runtime (AgentBackend → PydanticAI →
MiniMax-M2.7-highspeed), persistent memory, the MCP registry + permission gate,
Kokoro TTS (with loudness DSP), and the IPC servers the shell and audio
bridge connect to. It is the **single server** on both Unix sockets.

It does NOT: capture audio (the Swift bridge does), render anything (the
shell does), or implement skills/vision/plugins (those directories are
docstring-only stubs for future phases).

## Public interface

Entry point: `python -m assistant` (or the `assistant` console script,
wired in `pyproject.toml` `[project.scripts]`). Boot lives in
`src/assistant/__main__.py`.

The brain's external surface is the IPC wire protocol — see
[`ipc/README.md`](src/assistant/ipc/README.md) for every message type and
frame format. Internally, the only cross-module entry points other modules
rely on:

- `assistant.brain.backend.get_backend() -> AgentBackend` — returns the
  configured backend (always `PydanticAgentBackend` today).
- `assistant.brain.orchestrator.BrainOrchestrator` — `start()`,
  `run_turn(UserTurn) -> list[StreamEvent]`, `interrupt()`, `stop()`.
- `assistant.ipc.server.run_server(socket_path, subscribe=...)` +
  `set_brain_orchestrator(...)`.
- `assistant.ipc.publisher.get_publisher() -> Publisher`.
- `assistant.voice.orchestrator.brain_handle_audio_message(message)`,
  `configure_wake_word(models)`, `reset_wake_state()`.
- `assistant.memory.manager.MemoryManager` (via the orchestrator).
- `assistant.tts` — `KokoroTtsService`, `StreamingTtsRunner`,
  `TtsDispatcher`, `StubTtsService`, `TtsService` protocol.
- `assistant.config.load_settings() -> Settings`, `reload_settings()`.

## File inventory

```
pyproject.toml            — deps + ruff/mypy config + [project.scripts]
uv.lock                   — locked dependency graph
src/assistant/__init__.py — package marker
src/assistant/__main__.py — process entry: config, orchestrator build, two servers, bridge spawn
src/assistant/config.py   — pydantic-settings Settings (voice/llm/memory/session/mcp/skills)
src/assistant/paths.py    — filesystem layout (~/.assistant, Application Support)
src/assistant/logging.py  — structlog → stderr + brain.jsonl
src/assistant/shutdown.py — signal handlers
src/assistant/dialogue.py — streaming [SPEAK]…[/SPEAK] extractor (Python port)
src/assistant/brain/      — AgentBackend Protocol + PydanticAgentBackend + orchestrator (see its README)
src/assistant/ipc/        — protocol, publisher, server (see its README)
src/assistant/memory/     — MemoryManager + stores (see its README)
src/assistant/tts/        — Kokoro TTS + streaming runner + DSP (see its README)
src/assistant/voice/      — voice orchestrator (see its README)
src/assistant/wake/       — wake-word detector Protocol + openWakeWord (see its README)
src/assistant/mcp/        — MCP registry + permission policy (see its README)
src/assistant/vision/     — STUB: docstring only, not implemented
src/assistant/skills/     — STUB: docstring only, not implemented
src/assistant/skills/builtin/ — STUB
src/assistant/plugins/    — STUB
src/assistant/tools/      — STUB
src/assistant/models/     — STUB
tests/                    — pytest suite (152 tests)
```

## Data structures / types

Owned types live in `src/assistant/brain/types.py` (see the brain README):
`Message` (wire envelope), `UserTurn`/`StreamEvent` (AgentBackend),
`EpisodicTurn`/`SemanticChunk`/`KnowledgeFact`/`WorkingMemoryEntry` (memory).
Settings types live in `config.py` (`Settings`, `VoiceConfig`,
`LLMConfig`, `MemoryConfig`, `SessionConfig`, `McpConfig`, `SkillsConfig`).

## Dependencies

- **Depends on**: `assistant.brain.backend` → `pydantic_backend` →
  PydanticAI + OpenAI-compatible provider (MiniMax-M2.7-highspeed via `settings.llm`);
  `assistant.tts` → `kokoro-onnx` + `pyloudnorm` + `scipy` + `numpy`;
  `assistant.memory` → `aiosqlite` + `lancedb` + `sentence-transformers`;
  `assistant.wake` → `openwakeword` + `onnxruntime` + `numpy`;
  `assistant.mcp` → the MCP servers' external binaries (uvx/node/npx).
- **Depended on by**: the Tauri shell (IPC client) and the Swift audio
  bridge (audio-socket client). Both are in `apps/`.
- **External deps**: see `pyproject.toml`. Notable non-obvious ones:
  `pyloudnorm` (LUFS measurement in TTS DSP), `scipy`/`numpy` (limiter +
  embedder), `pyobjc-framework-Vision/Quartz` (macOS-only, loaded lazily).

## Invariants & gotchas

- **The brain is the single server on both sockets**; `run_server(...)`
  is called twice in `__main__._run()` (subscribe=True for the shell,
  subscribe=False for the bridge). The bridge never reads replies.
- **`Message` is the only wire envelope** — add new IPC event types to
  `brain/types.py`, then to the Rust `VoiceEvent`/`ClaudeCodeEvent` unions
  and the TS `VoiceEvent` types.
- **Do NOT block the asyncio loop.** ML work (Kokoro, embeddings, VAD,
  wake) must run via `asyncio.to_thread` / `run_in_executor`.
- **The orchestrator must be started ONCE** (`set_brain_orchestrator` +
  `start()`); turns reuse the persistent session_id.
- **Do not import Anthropic / claude-agent-sdk outside
  `brain/claude_code_backend.py`** (retired, reference only).
- **Do not log API keys**, even at DEBUG.
- **`logging.py` routes structlog through stdlib** so events reach BOTH
  stderr and `~/.assistant/logs/brain.jsonl` (the old stderr-only setup
  made the JSONL dead).
- **mypy**: run from `apps/brain`; the numpy-stub `[syntax]` error is an
  environment issue (3.11 target vs 3.12 stub syntax) — not your code.
- **Config precedence**: env `ASSISTANT_*` overrides TOML; `[llm] api_key`
  or `ASSISTANT_LLM_API_KEY` wins over the legacy `~/.claude/settings.json`.

## Common tasks

1. **Add a new IPC event type**: define it in `brain/types.py` (subclass
   `BaseMessage`, literal `type`), add to the `Message` union; handle it in
   `ipc/server._dispatch` or `voice/orchestrator.brain_handle_audio_message`;
   add the matching Rust enum variant + TS union; add a round-trip test.
2. **Swap the reasoning provider**: edit `settings.llm` (base_url, model,
   api_key). No code change above `pydantic_backend.py`. If the provider
   needs different stream handling, extend `PydanticAgentBackend` — do NOT
   add a new backend without updating `get_backend()`'s single conditional.
3. **Add a brain-side background task**: run it inside `_run()`'s
   `asyncio.gather` (with the two `run_server` calls) and cancel on
   shutdown in the `finally`.
4. **Change logging**: edit `logging.py` (structlog processors) — the
   JSONL mirror + stderr share the stdlib routing.

## Testing

```bash
cd apps/brain && uv run --quiet python -m pytest -q      # 152 tests
cd apps/brain && uv run --quiet ruff check src/assistant/...
cd apps/brain && uv run --quiet mypy src/assistant/...
```

Not covered: real network calls to MiniMax (tests use stub backends), real
Kokoro inference in most tests (StubTtsService), real LanceDB writes
(in-memory stores). The `tests/` dir has one file per subsystem; see each
subsystem README for what its tests cover.

## Cross-references

[Root README](../../README.md) · [System architecture](../../ARCHITECTURE.md) ·
[brain](src/assistant/brain/README.md) · [ipc](src/assistant/ipc/README.md) ·
[memory](src/assistant/memory/README.md) · [tts](src/assistant/tts/README.md) ·
[voice](src/assistant/voice/README.md) · [wake](src/assistant/wake/README.md) ·
[mcp](src/assistant/mcp/README.md)
