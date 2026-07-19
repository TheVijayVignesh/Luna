# Brain Core (`apps/brain/src/assistant/brain`)

## Purpose

The reasoning runtime. Defines the `AgentBackend` Protocol, the single
production implementation (`PydanticAgentBackend` — PydanticAI over an
OpenAI-compatible provider, MiniMax-M2.7-highspeed today), and
`BrainOrchestrator` — the composition root that turns a `UserTurn` into
ordered `StreamEvent`s plus streaming TTS, memory writes, and shell-facing
events. Also owns the `StreamEvent`/`UserTurn`/`Message` schemas (in
`types.py`), the SDK-event mapping adapter, the dialogue layer, and the
retired Claude-Code backend.

The system prompt is rendered by the layered, data-driven
`assistant.persona.Persona` (ADR-033) — a configurable companion identity
whose personality originates at the prompt level, not in a post-processing
rewrite.

It does NOT: talk to the shell directly (goes through `ipc/`), store
memory (goes through `memory/`), or render audio (goes through `tts/`).

## Public interface

### `backend.py`

- `class AgentBackend(Protocol)` — lifecycle contract:
  - `async start(system_prompt: str, session_id: str | None = None) -> None`
  - `async send(turn: UserTurn) -> AsyncIterator[StreamEvent]`
  - `async interrupt() -> None`  (barge-in)
  - `async heartbeat() -> None`  (liveness; raises if stalled)
  - `async stop() -> None`
  - `name: str`
- `get_backend() -> AgentBackend` — returns `PydanticAgentBackend()`
  (the ONLY conditional; adding a backend = one new file + one branch here).

### `pydantic_backend.py` — `PydanticAgentBackend(AgentBackend)`

- `__init__` reads `settings.llm` (base_url, model, api_key,
  max_history_messages, disable_thinking).
- `start(system_prompt, session_id)` — builds the PydanticAI `Agent`,
  registers the MCP registry (via `register_mcp_registry`) and permission
  hook (`set_permission_hook`); lazily imports pydantic-ai.
- `send(turn)` — async generator yielding `StreamEvent`s; streams text
  deltas through a `_ThinkStripper`, ends with `end`, or `interrupt` on
  barge-in. Uses an `asyncio.Lock` + an interrupt `Event` (Phase 6 fix:
  never cancel the pending read from a different task — see Invariants).
- `interrupt()` — sets `_cancelled` + sets the interrupt `Event`; the
  `send()` coroutine cancels the read in its own task.
- `stop()`, `heartbeat()` (no-op), `register_mcp_registry`,
  `register_mcp_servers`, `set_permission_hook`.
- `_messages` holds the PydanticAI `ModelMessage` history (persists
  across turns, trimmed to `max_history_messages`).

### `orchestrator.py` — `BrainOrchestrator`

- `__init__(*, backend, memory_stores, publisher, mcp_registry=None,
  tts_service=None, tts_voice, tts_speed, episodic_n, semantic_top_k,
  knowledge_top_k, semantic_relevance, memory_confidence,
  session_timeout_s, persona=None, system_prompt_prefix=None,
  enable_tts_request)`
- `async start() -> session_id` — boots the backend once with the persona
  system prompt, emits `claude_code_session_started` + `BrainStatus(ready)`.
- `async run_turn(turn: UserTurn) -> list[StreamEvent]` — composes
  memory context, streams the backend through the dialogue layer, drives
  `StreamingTtsRunner`, persists memory, extracts `[MEMORY]` notes into
  durable profile facts, emits `turn_completed`.
- `async interrupt()` — cancels the active TTS runner + `backend.interrupt()`.
- `async stop()` — cancels TTS + backend.
- `session_id` / `is_running` properties.
- `memory_manager` attribute: the `MemoryManager` facade (Phase 6).

### `types.py`

`Message` (discriminated-union wire envelope), `UserTurn`, `StreamEvent`
(types: `text_delta`, `thinking_delta`, `tool_use`, `tool_result`,
`permission_request`, `permission_decision`, `interrupt`, `error`, `end`),
`PermissionRequest`, and memory schemas (`EpisodicTurn`, `SemanticChunk`,
`KnowledgeFact`, `SessionSummary`, `WorkingMemoryEntry`). **This is the
single source of truth for the wire protocol.** Full field lists in
[`types.py`](types.py).

### `sdk_stream.py`

`claude_events_to_stream(...)` — maps `claude-agent-sdk` content blocks
into our `StreamEvent` flat envelope. Used only by the retired
`ClaudeCodeBackend`.

### `dialogue.py` (top-level `assistant/dialogue.py`, not in this dir)

`DialogueLayer` — streaming `[SPEAK]…[/SPEAK]` extractor. The brain is
the authoritative spoken-text source; the shell-side `dialogueLayer.ts`
mirrors it byte-for-byte. **If you change one, change the other.**

## File inventory

```
__init__.py             — package marker
backend.py              — AgentBackend Protocol + get_backend() factory
claude_code_backend.py  — RETIRED (reference only); ClaudeCodeBackend via claude-agent-sdk
hooks.py                — PreToolUse/Stop hooks for the retired backend
orchestrator.py         — BrainOrchestrator composition root
pydantic_backend.py     — PydanticAgentBackend (production)
sdk_stream.py           — claude-agent-sdk → StreamEvent mapping (retired path)
types.py                — Message / StreamEvent / UserTurn / memory schemas
```

## Data structures / types

- `Message` — `RootModel[Union[...]]` discriminated on `type`. Every IPC
  frame. Fields: `id: str`, `type: str`, `ts_ms: int` (+ type-specific).
- `StreamEvent` — flat model-agnostic event; `type` is a closed Literal
  union; optional fields per type. `extra="forbid"`.
- `UserTurn` — `text`, `session_id`, `images`, `audio_path`.
- `WorkingMemoryEntry` — `key`, `value`, `session_id`, `updated_at`.

## Dependencies

- **Depends on**: `assistant.ipc.publisher` (publish events),
  `assistant.memory` (`MemoryStores`, `MemoryManager`, working store),
  `assistant.tts` (`StreamingTtsRunner`, `TtsService`, `StubTtsService`),
  `assistant.dialogue`, `assistant.mcp.permissions`, and (in the backend)
  `pydantic-ai` + `openai` (lazy).
- **Depended on by**: `assistant.__main__` (constructs the orchestrator),
  `assistant.ipc.server` (`set_brain_orchestrator` + dispatch).
- **External deps**: `pydantic`, `pydantic-settings`, `pydantic-ai-slim`,
  `structlog`.

## Invariants & gotchas

- **`AgentBackend` is the ONLY interface the rest of the brain depends
  on.** Never import pydantic-ai/openai outside `pydantic_backend.py`.
- **`get_backend()` has a single conditional.** Adding a backend = one new
  file implementing `AgentBackend` + one branch here. No registry of
  unimplemented backends, no abstract base class, no `NotImplementedError`.
- **Barge-in must not corrupt the turn** (Phase 6 fix): `interrupt()`
  only sets `_cancelled` + an `Event`; `send()` cancels the PydanticAI
  read **in its own task**. Do NOT revert to cross-task `task.cancel()`
  — that raises `Attempted to exit cancel scope in a different task` and
  strands the shell in Error. Regression test:
  `tests/test_orchestrator_integration.py::test_barge_in_interrupt_does_not_raise_generator_exit`.
- **`run_turn` must be called on a started orchestrator** — it raises
  `RuntimeError` otherwise.
- **The orchestrator is the single composition root.** Turn events reach
  the shell ONLY through the publisher fan-out, in order.
- **`interrupt` StreamEvent vs `error`**: barge-in yields a clean
  `interrupt` event (the FSM goes Interrupted→Listening); a real failure
  yields `error`. Never conflate them.
- **Memory context is folded into the user turn text** (a prefix), not
  sent as a separate channel. `_compose_turn_context` uses the
  `MemoryManager` facade.
- **Sentence segmentation is deliberately naive** (`.!?\n`) — replacing it
  is fine, but keep the function's contract `(complete, remainder)`.

## Common tasks

1. **Add a reasoning provider / swap model**: change `settings.llm`
   (base_url/model/api_key). If stream shaping differs, edit
   `pydantic_backend.send`'s `_ThinkStripper` handling — do not add a new
   backend.
2. **Add a new `StreamEvent` type**: extend the Literal in `types.py`,
   then handle it in `orchestrator.run_turn`'s `async for` loop; if it
   should reach the shell, add the matching `_shell(...)` call + Rust/TS
   event union entries.
3. **Change what gets remembered per turn**: edit `run_turn`'s `_persist`
   call, `MemoryManager.append_turn`, and `remember_notes` (see memory
   README). Do NOT write memory inline in the prompt.
4. **Tune the persona / personality**: edit the `[assistant]` /
   `[personality]` / `[speech]` blocks in `~/.assistant/config.toml`
   (rendered by `assistant.persona.Persona`). The `[SPEAK]` directive is
   in the Speech Style layer and is asserted by
   `tests/test_dialogue_layer_directive.py`.

## Testing

```bash
cd apps/brain && uv run --quiet python -m pytest -q tests/test_pydantic_backend.py \
  tests/test_orchestrator_integration.py tests/test_sdk_stream.py \
  tests/test_persistent_session.py tests/test_interrupt_dispatch.py
```

Coverage: backend lifecycle + interrupt (stub `run_stream`), orchestrator
full-turn pipeline with stub backend + memory, persistent-session contract,
IPC interrupt dispatch, directive-in-prompt assertions. Not covered: real
MiniMax network calls, real MCP server spawning.

## Cross-references

[brain README](../../../README.md) · [System architecture](../../../../../ARCHITECTURE.md) ·
[ipc](../ipc/README.md) · [memory](../memory/README.md) · [tts](../tts/README.md) ·
[voice](../voice/README.md)
