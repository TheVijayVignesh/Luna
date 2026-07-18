# Assistant — System Architecture (agent-facing)

This is the **agent-facing** system design. It tells you how the pieces
connect, why the architecture is shaped this way, and the invariants a
naive edit would break. For the canonical, phase-by-phase process-topology
deep dive see [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md); for every
decision with rationale see [`docs/DECISIONS.md`](docs/DECISIONS.md).

Read [`README.md`](README.md) first for the module index + routing guide.

## High-level data flow

The companion is three long-lived processes + one renderer. Everything
hangs off two Unix sockets that the **Python brain is the single server
on** (the Swift bridge and the Tauri shell are both *clients*).

```
MacBook mic
   │
   ▼
Swift Audio Bridge  ──(AudioFrame/VadState/SttPartial/SttFinal/WakeWord)──┐
   • passive input tap (no VPIO — ADR-028); follows default input (ADR-029)   │
   • Silero VAD, WhisperKit, wake matcher                                   ▼
                                                                  ┌─────────────────┐
                                                                  │  PYTHON BRAIN   │
                                                                  │  (single asyncio)│
                                                                  │                 │
                                                                  │  ipc/server.py   │ two run_server() calls
                                                                  │  voice/orchestrator.py → publisher fan-out
                                                                  │  brain/orchestrator.py → AgentBackend (PydanticAI)
                                                                  │    → MiniMax-M2.7-highspeed (HTTP, OpenAI-compatible)
                                                                  │  memory/manager.py (profile/episodic/working)
                                                                  │  tts/ (Kokoro streaming + LUFS DSP)
                                                                  │  mcp/ (registry + permissions)
                                                                  └────────┬────────┘
                                                                           │ /tmp/assistant.sock (subscribe=True)
                                                                           ▼
                                                     ┌──────────────────────────────┐
                                                     │  TAURI SHELL (Rust host)      │
                                                     │  • ipc.rs voice consumer →    │
                                                     │    assistant://voice_event    │
                                                     │  • supervisor.rs spawns brain │
                                                     └──────────────┬───────────────┘
                                                                    ▼
                                                     ┌──────────────────────────────┐
                                                     │  WebView (React + three.js)  │
                                                     │  • TauriVoiceAdapter →       │
                                                     │    ConversationManager FSM  │
                                                     │  • SceneRoot → AvatarController
                                                     │  • WebAudioPlayer (TTS out) │
                                                     └──────────────────────────────┘
```

**Voice→reply request flow** (the money path):

1. Bridge captures mic → pushes `AudioFrame` + `VadState` +
   `SttPartial`/`SttFinal` + bridge-side `WakeWord` onto the **audio
   socket**.
2. Brain `voice/orchestrator.brain_handle_audio_message()` republishes
   them on the in-process `Publisher` bus.
3. Shell's Rust `ipc.rs` voice consumer (subscribed on the main socket)
   emits them as Tauri events (`assistant://voice_event`).
4. WebView `TauriVoiceAdapter` routes them into `ConversationManager`
   (`onWakeWord`/`onVadSpeech`/`onPartialTranscript`/`onFinalTranscript`).
5. On final transcript, the manager opens a turn via `BrainClaudeCode`
   → Rust `brain_send_turn` command → `UserTurnMsg` on the main socket →
   brain `ipc/server._dispatch_user_turn` → `BrainOrchestrator.run_turn`.
6. The orchestrator streams the reasoning output through the dialogue
   layer ([SPEAK] extraction) and `StreamingTtsRunner` (Kokoro), which
   publishes `tts_start`/`tts_audio`/`tts_end` (with per-20 ms visemes)
   back to the shell.
7. The shell's WebAudioPlayer plays the audio and drives the avatar's
   mouth from the viseme stream. Barge-in: `onVadSpeech` during Speaking
   → `brain_cancel_turn` → `InterruptMsg` → orchestrator cancels the
   reasoning stream + TTS worker.

## Key architectural decisions and *why*

| Decision | Why |
|---|---|
| **Three processes** (Rust shell / Python brain / Swift bridge) | Tauri must own the window (NSWindow is Rust); asyncio handles the brain's I/O fan-out; the Swift bridge owns the audio device to avoid Core Audio contention and to reach Core ML/ANE. VPIO (voice-call mode, which ducks all other apps' audio) is opt-in, not the default (ADR-028). |
| **Brain is the single server on both sockets** | Pre-5.5 the audio socket had no server (both sides were clients). Now the bridge connects to the brain as a client and pushes frames; the shell subscribes on the main socket. |
| **`AgentBackend` Protocol, one implementation (`PydanticAgentBackend`)** | Provider independence. The brain depends only on the Protocol; MiniMax-M2.7-highspeed is a thin OpenAI-compatible client behind `[llm]` config (ADR-026). Swapping providers = config change. |
| **PydanticAI as the agent framework** (ADR-026) | Open-source (MIT), streaming, tool-capable; it's an HTTP client (no subprocess to supervise). |
| **Kokoro-82M for TTS** | Only open model meeting every hard constraint (Apache, maintained, streaming, <150 ms, phoneme-granular visemes). See `docs/VOICE_SYSTEM.md`. |
| **Loudness = LUFS normalize + true-peak limiter** | Raw Kokoro is ~-22 LUFS. A linear loudness gain + lookahead limiter reaches ~-14 LUFS with 0% distortion; naive gain multiplies clip or distort (75% THD measured). See `docs/BRAIN_RUNTIME.md`. |
| **`MemoryManager` facade over profile/episodic/working** | Provider-independent; retrieves *relevant* memory (recent + semantic) instead of blindly injecting history. See `docs/MEMORY_ARCHITECTURE.md`. |
| **Conversation session lives in the shell FSM** | The wake-phrase gate is an Idle→Listening FSM decision; `ConversationSessionManager` makes it one check. The brain only holds the memory side (parallel working-memory timer). |
| **Barge-in cancels via `InterruptMsg`, not a socket drop** | Preserves the persistent reasoning session; the shell's FSM handles Interrupted→Listening. (Phase 6 fixed the PydanticAI cross-task cancel-scope race — see `docs/BRAIN_RUNTIME.md`.) |

## Global invariants

- **Wire format**: every IPC frame is `4-byte big-endian length + UTF-8 JSON`
  (see `apps/brain/src/assistant/ipc/protocol.py`); frames > 8 MiB rejected.
- **`Message` is the single discriminated-union envelope** for every socket
  (`brain/types.py`), discriminated on `type`. Add new event types there,
  then to the Rust `VoiceEvent`/`ClaudeCodeEvent` unions and the TS types.
- **The brain is the single server** on `/tmp/assistant.sock` and
  `/tmp/assistant-audio.sock`. The Swift bridge never reads replies.
- **No module writes another module's DB tables directly.** Memory stores
  are only touched via their own classes / the `MemoryManager`.
- **The conversation FSM (`ConversationStateMachine`) is the source of
  truth** for what the companion can do. Illegal transitions throw.
- **Do NOT log API keys**, even at DEBUG (config.py, logging.py).
- **Do NOT block the asyncio loop**: ML inference runs via
  `asyncio.to_thread` / `loop.run_in_executor`.
- **One `TtsStart` + one `TtsEnd` per turn** (streaming TTS contract); the
  shell keeps a single session invariant.
- **The dialogue layer is mandatory and always on** (`[SPEAK]…[/SPEAK]`
  extraction); the brain is the authoritative spoken text source.
- **Python side**: ruff + mypy `--strict`; protocol-based DI; no globals
  (except the documented process-wide singletons: publisher, wake service);
  no f-strings in log calls; no `print`. **Rust**: clippy + fmt; `tracing`
  not `println!`. **TS**: eslint + prettier; Zustand for state.

## Known tech debt / intentional shortcuts

> Do NOT "fix" these without an ADR. They are deliberate.

- **`memory/knowledge.py` production store is `InMemoryKnowledgeStore`**
  (used by `__main__.py`); LanceDB-backed `LanceDBKnowledgeStore` exists but
  is not the default. Profile memory therefore does not persist across
  restarts yet.
- **`memory/semantic.py` LanceDB table is empty until something writes
  chunks** — semantic search logs a benign "Table not found" warning per
  turn until then. `InMemorySemanticStore` exists for tests.
- **`brain/claude_code_backend.py` is retired but kept for reference** —
  `get_backend()` always returns `PydanticAgentBackend`. Don't re-enable it.
- **`vision/`, `skills/`, `plugins/`, `tools/`, `models/` are docstring-only
  stubs** for future phases — not implemented. Don't wire them.
- **`apps/shell/src/src/` and `apps/shell/src/src-tauri/` are stale
  directories** (leftover from a rename) — not imported by Vite/Rust.
- **The Swift bridge's wake matcher runs on WhisperKit partials + finals**
  (ADR-016); the brain's openWakeWord detector also runs on forwarded PCM.
  Both exist; the bridge path is the one the shell's session reacts to.
- **mypy `python_version = 3.11` vs installed numpy stubs**: `mypy` on files
  importing numpy currently fails with a `[syntax]` error inside the numpy
  stub (Python 3.12+ `type` statements). This is an environment issue, not
  your code — don't "fix" it by editing numpy stubs.
- **`shell` conversation defaults**: `silenceTimeoutMs` and `thinkingCapMs`
  are tuned for the real bridge cadence + cold LLM (see the manifest) —
  don't tighten them to "fast" values without re-measuring.

## Where to go next

- Full process topology / IPC table: `docs/ARCHITECTURE.md`
- ADR index + rationale: `docs/DECISIONS.md`
- Latency budgets: `docs/PERFORMANCE.md`
- Reasoning runtime: `docs/BRAIN_RUNTIME.md`
- Conversation pipeline + sessions: `docs/CONVERSATION.md`, `docs/CONVERSATION_SESSION.md`
- Memory: `docs/MEMORY_ARCHITECTURE.md`
- Voice: `docs/VOICE_SYSTEM.md`
- Companion manifest reference: `docs/COMPANION.md`
- Phase status: `docs/ROADMAP.md`
