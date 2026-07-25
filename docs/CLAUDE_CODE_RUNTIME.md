# Claude Code Runtime Integration (Phase 5.4)

> **Superseded (Phase 5.5).** Claude Code is no longer the implementation
> target. The provider-independent **Brain Runtime** (PydanticAI + an
> OpenAI-compatible provider, today MiniMax-M2.7-highspeed) replaces it behind the
> same `AgentBackend` Protocol. The `ClaudeCodeBackend` and this document
> are retained for reference. See [`BRAIN_RUNTIME.md`](BRAIN_RUNTIME.md)
> and ADR-026 for the current architecture.

This document is the canonical reference for how Claude Code is
integrated into the desktop companion as the project's
**permanent reasoning engine**. It captures the
research-stage findings, the architectural decisions, and
the runtime contract that Phase 5.4 establishes.

## Research findings

### The official SDK

**`claude-agent-sdk`** is Anthropic's official SDK for building
autonomous AI agents on top of Claude Code. It wraps the bundled
Claude Code CLI binary over stdio and exposes a Python API. From
the official docs (https://code.claude.com/docs/en/agent-sdk/python):

> The Claude Agent SDK (`claude-agent-sdk`) is Anthropic's official
> Python package for building autonomous AI agents. It wraps a
> bundled Claude Code CLI binary over stdio, giving Python code
> direct access to file operations, terminal commands, and
> multi-step workflow chaining without manual tool-loop management.

The SDK is what the brain already uses
(`apps/brain/src/assistant/brain/claude_code_backend.py`). This
is the right path. The alternative — wrapping the CLI in a
subprocess and parsing the terminal — is explicitly **not**
recommended, and the spec for Phase 5.4 makes the same point:

> Don't assume the CLI is the best integration point. If
> Anthropic provides a supported SDK, protocol, or structured
> interface for Claude Code that better supports streaming,
> session persistence, or tool execution, prefer the official
> approach over wrapping the CLI.

### The two interaction modes

The SDK exposes two modes:

| Mode            | Class             | Lifetime                            | When to use |
|-----------------|-------------------|-------------------------------------|-------------|
| One-shot query  | `query()`         | Fresh session per call              | Stateless, lambda-style work |
| **Streaming**   | **`ClaudeSDKClient`** | **Persistent multi-turn session** | **The companion's entire lifetime** |

The official docs are explicit:

> **Streaming Input Mode** (Default & Recommended) - A
> persistent, interactive session. […] It is the **preferred** way
> to use the Claude Agent SDK. It provides full access to the
> agent's capabilities and enables rich, interactive
> experiences. It allows the agent to operate as a long lived
> process that takes in user input, handles interruptions,
> surfaces permission requests, and handles session management.

**Decision: `ClaudeSDKClient` (streaming mode) is the only
mode this project uses.** The companion is a long-lived
process with a single user. The brain's `ClaudeCodeBackend`
already uses `ClaudeSDKClient`; Phase 5.4 keeps that choice
and ensures the orchestrator does NOT create a new client
per turn.

### Session persistence

The SDK supports session continuity through two complementary
mechanisms:

1. **`session_id` (in-process).** Capture the session_id from
   the init message and pass it back to subsequent turns.
   Same process, same in-memory state.
2. **`SessionStore` (cross-process).** Mirror the transcript
   to external storage (S3, Redis, Postgres, or a file) so
   the session can be resumed across host restarts.

The companion's primary use case is a long-running desktop
app with one user — `session_id` is sufficient. Cross-host
resumability is a future capability and is **out of scope**
for Phase 5.4 (the spec calls out "future" several times for
memory, automation, etc.).

**Decision: the orchestrator owns one `ClaudeSDKClient` for
the lifetime of the app. The session_id is captured at start
and reused for every turn. The client is started ONCE at app
launch and stopped ONCE at app shutdown.**

### Streaming output

The SDK exposes a `receive_messages()` async iterator that yields
typed blocks:

- `TextBlock` — Claude Code's spoken text (what becomes `text_delta`)
- `ThinkingBlock` — internal reasoning (out of bounds for the user)
- `ToolUseBlock` — Claude Code is calling a tool
- `ToolResultBlock` — a tool's result
- `ResultMessage` — the end of the turn

Phase 5.4 wires the brain's existing `sdk_stream.adapt_messages()`
adapter to the dialogue layer, which extracts the spoken text
from the `text_delta` events. The `thinking_delta`, `tool_use`,
and `tool_result` events stay inside the brain and are
**never** sent to the shell.

### Interruption

`ClaudeSDKClient.interrupt()` cancels the in-flight turn. The
brain's `ClaudeCodeBackend.interrupt()` already calls this.
Phase 5.4 wires it to the shell's `ConversationManager.interrupt()`:

```
shell barge-in detected
   ↓
manager.interrupt("user_speech")
   ↓
claudeCode.handle.cancel()  (5.2 path)
   ↓
brain forwards cancel to ClaudeCodeBackend.interrupt()
   ↓
ClaudeSDKClient.interrupt()  (SDK call)
   ↓
tts stops, audio stops, state returns to Listening
```

The SDK's interrupt is mid-turn — Claude Code may emit a final
token or two before the cancel settles. The brain's
adapter continues to drain the stream after interrupt so the
SDK cleans up its subprocess correctly.

### MCP integration

The SDK accepts an `mcp_servers` config on `ClaudeAgentOptions`.
The brain's `ClaudeCodeBackend.register_mcp_registry()` already
wires the project's `McpRegistry` into this config.

**Decision (5.4): no new MCP work. The runtime is launched
with the existing `default_registry()`, so every future
MCP server the project adds is immediately available to
Claude Code. The architecture assumes Claude Code owns all
future tool execution.**

### Failure recovery

The SDK can crash, hang, disconnect, or fail to launch. The
existing brain-side `ClaudeCodeBackend` has a heartbeat
watchdog that detects stalls and surfaces a `RuntimeError`
to the parent `BrainSession`, which can respawn the subprocess.

**Decision (5.4): keep the existing watchdog. Add a
"connected" / "disconnected" / "restarting" event stream
on the IPC so the shell can show a "Reconnecting…" toast
without requiring an app restart. The spec calls for
"ConversationManager should recover without requiring an
application restart" — the watchdog + shell-visible
state covers that.**

## Architectural decisions

| Decision                                       | Rationale                                |
|------------------------------------------------|------------------------------------------|
| Use `claude-agent-sdk` (already in use)         | Official SDK; CLI wrap is anti-pattern    |
| Use `ClaudeSDKClient` (streaming mode)          | Persistent session; mid-turn interrupt   |
| Single client for the app lifetime             | Avoids subprocess churn; one session_id  |
| Reuse `session_id` across turns                | Context persistence without a SessionStore|
| Brain runs the dialogue layer                   | The dialogue layer is the boundary       |
| Shell never sees raw `text_delta`               | Thinking + tools stay internal           |
| Shell receives `speak_delta`                    | Spoken text, post-dialogue-layer          |
| TTS stays in the brain                          | The pipeline is "Claude Code → dialogue   |
|                                                | → Kokoro → IPC → shell audio"            |
| Watchdog for stall detection (existing)         | Spec calls for "recover without restart"  |
| MCP server registry is wired at launch          | Future MCP servers are immediately       |
|                                                | available to Claude Code                  |

## Runtime contract

The IPC contract between the shell and the brain is now:

**Shell → Brain (existing):**
- `wake_word`, `vad_state`, `stt_partial`, `stt_final` (audio side)
- `user_turn` (new in 5.4 — the shell hands the user's utterance
  to the brain for Claude Code)

**Brain → Shell (new in 5.4):**
- `speak_delta` — the dialogue-layer output (post-filtered
  spoken text). The shell uses this for the speech bubble
  AND for any TTS played locally (if the brain doesn't drive
  Kokoro).
- `claude_code_session_started` — fired when Claude Code
  boots. The shell records the session_id and the
  "connected" state.
- `claude_code_session_disconnected` — fired on unexpected
  disconnect. The shell shows a "Reconnecting…" indicator.
- `claude_code_session_resumed` — fired when the watchdog
  respawns the subprocess. The shell clears the indicator.
- `claude_code_error` — Claude Code returned an error or
  the subprocess crashed. The shell's `ConversationManager`
  transitions to `Error` and the renderer shows the
  state-driven error glow.

**Brain → Shell (existing):**
- `tts_start`, `tts_audio`, `tts_end` — Kokoro audio
  chunks. The brain drives Kokoro with the spoken text and
  streams the audio to the shell.

## Lifecycle

```
Application launches
   ↓
Brain boots
   ↓
BrainOrchestrator.start()
   ├─ ClaudeCodeBackend.start(system_prompt, session_id)
   │   ├─ claude_agent_sdk.ClaudeSDKClient(options)
   │   ├─ client.connect()
   │   ├─ heartbeat watchdog task starts
   │   └─ session_id is captured
   ↓
Shell boots
   ├─ TauriVoiceAdapter subscribes to IPC events
   ├─ ConversationManager.start()
   │   └─ Reads session_id from the brain (sent via
   │       claude_code_session_started)
   ↓
User speaks
   ↓
TauriVoiceAdapter → ConversationManager.onFinalTranscript
   ↓
ConversationManager → ClaudeCodeAdapter → brain
   ↓
Brain: user_turn → ClaudeCodeBackend.send(turn)
   ↓
ClaudeCodeBackend: stream TextBlock events
   ↓
Brain: stream events → DialogueLayer → speak_delta events
   ↓
Shell: TauriVoiceAdapter.onSpeakDelta → IClaudeCode.onSpeak
   ↓
ConversationManager.onSpokenToken → speech bubble + TTS
   ↓
Brain: speak_delta → Kokoro TTS → tts_audio events
   ↓
Shell: TauriVoiceAdapter.onTtsAudio → WebAudioPlayer
   ↓
Avatar lip-syncs from PCM amplitude (existing Phase 4 code)
   ↓
User continues conversation
   ↓
(ClaudeCodeBackend.send is called again — same session_id)
   ↓
Application exits
   ↓
BrainOrchestrator.stop()
   ├─ ClaudeCodeBackend.stop()
   │   └─ ClaudeSDKClient.disconnect()
   ↓
Claude Code subprocess exits cleanly
```

## What Phase 5.4 ships

- **Brain-side Python dialogue layer** — port of the
  shell-side `DialogueLayer` to Python. Same algorithm,
  same tests (ported to pytest). 19 tests pass.
- **Persistent session** — the orchestrator starts
  Claude Code ONCE in `start()` and reuses the
  session_id for every `run_turn()`. 10 tests pin the
  contract in `test_persistent_session.py`.
- **Brain-side IPC dispatch** — `UserTurnMsg` and
  `BrainStatus` are added to the wire envelope
  (`apps/brain/src/assistant/brain/types.py`).
  The IPC server (`ipc/server.py`) routes `UserTurnMsg`
  frames to the registered `BrainOrchestrator.run_turn()`
  via `set_brain_orchestrator()`. The reply is `Pong`;
  the actual response events flow back on the
  publisher bus. 7 tests pin the dispatch contract
  in `test_user_turn_dispatch.py`.
- **Brain publishes `BrainStatus{state: "ready"}`** —
  emitted on `start()` so the renderer's
  `TauriVoiceAdapter` can transition the FSM out of
  `Disconnected`. The shell is otherwise stuck in
  `Disconnected` until the brain signals readiness.
- **Tauri-side forwarding** — the Rust IPC process
  (`apps/shell/src-tauri/src/ipc.rs`) parses each
  `Hello{world: "type|key=value|..."}` carrier and
  forwards it on the new `assistant://claude_code_event`
  Tauri channel. The shell-side `BrainClaudeCode`
  re-parses the world field into typed
  `ClaudeCodeEvent`s.
- **Shell-side `BrainClaudeCode` adapter** —
  implements `IClaudeCode` and is wired into
  `ConversationManager` via the late-bound
  `__test__setClaudeCode` injection point (the IPC
  bus is async; the manager is constructed first
  and the adapter is wired once the bus resolves).
  18 tests cover routing, the world parser,
  drop-on-error, and end-to-end wire format.
- **Failure recovery** — `_run_turn_safely` catches
  background exceptions, logs them, and emits a
  `claude_code_error` event so the shell can
  transition to `Error`. The shell drops malformed
  world strings with a console warning. Stale
  events (wrong session id, no active handle) are
  silently dropped.
- **Interrupt semantics** — `interrupt()` calls
  `ClaudeCodeBackend.interrupt()` without killing
  the session. The session_id is preserved across
  interrupts; the next `run_turn()` reuses it.
- **Test totals** — 205 shell + 105 brain tests,
  all green.
