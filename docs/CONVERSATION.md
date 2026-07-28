# Conversation Architecture (Phase 5)

This document describes the conversational pipeline introduced in
**Phase 5 — Conversational Companion**. It is the source of truth for the
`ConversationManager` subsystem, the state machine that drives the avatar
during a conversation, and the event bus that connects wake word → STT →
Claude Code → dialogue layer → TTS → animation → speech bubble.

Phase 4 already ships the visual foundation (VRM, holographic material,
idle animation library, speech bubble, state-driven glow). Phase 5
**extends** it. It does not redesign it. Every new subsystem in this
document plugs into the existing `CompanionPackage` manifest, the
existing controllers, and the existing publisher-bus IPC.

## Canonical architecture (revised during Phase 5.5)

The earlier draft of this document referred to Claude Code as the
permanent reasoning engine. Phase 5.5 replaces the implementation
target: the intelligence layer is now a **provider-independent Brain
Runtime** (PydanticAI agent framework + an OpenAI-compatible provider —
today MiniMax-M2.7-highspeed). The surrounding pipeline, the IPC wire format, and
the `ConversationManager` are unchanged. See `docs/BRAIN_RUNTIME.md`
for the full runtime reference and `docs/DECISIONS.md` (ADR-026) for
the framework selection.

The pipeline is therefore:

```
Microphone
   ↓
Wake Word
   ↓
Streaming Speech-To-Text
   ↓
ConversationManager (orchestrator; state machine)
   ↓
Brain Runtime (PydanticAI + OpenAI-compatible provider)
   ↓
MCP Servers / Skills / Tools (reasoning, planning, coding, file ops)
   ↓
Streaming Response (token deltas)
   ↓
Dialogue / Personality Layer    ← transforms engineering-style output
   ↓                                into natural conversational speech
Kokoro Streaming TTS (sentences synthesise as they stream)
   ↓
Audio Playback + Phoneme-Driven Lip Sync
   ↓
Avatar
```

### Why the Brain Runtime is the brain, not just an LLM

The Brain Runtime is the central reasoning engine. It owns:

- reasoning
- planning
- tool use
- MCP servers
- coding
- operating-system interaction
- (future) screen understanding
- (future) memory
- (future) automation
- (future) every intelligent capability

The avatar is the body. Kokoro is the voice. The renderer is the
visual representation. **The Brain Runtime is the intelligence.** Every
intelligent behaviour the companion will ever exhibit flows through it;
nothing bypasses it. The reasoning provider (today MiniMax via an
OpenAI-compatible endpoint) is replaceable behind a thin client — see
`docs/BRAIN_RUNTIME.md`.

### The dialogue layer (mandatory, always on)

Claude Code reasons like an engineer. Its raw output may look like:

> "I searched the workspace, found the issue in
> AnimationController.ts, applied a patch, restarted the
> application and reran the tests."

Useful internally. NOT what the companion should say.

The dialogue layer is a mandatory transform between Claude Code
and TTS. It rewrites the raw output into natural conversational
speech:

> "I found the issue. I've fixed it and everything looks
> good now."

or simply

> "Done."

or

> "That should work now."

The user should never hear raw implementation details unless
they explicitly ask. The dialogue layer is always on; it cannot
be turned off by a manifest flag, a future "verbose mode", or a
chat config. Quiet, in-character speech is the design contract.

#### How the dialogue layer works (Phase 5.3)

Claude Code is instructed, via the orchestrator's system-prompt
prefix, to wrap every user-facing utterance in `[SPEAK]…[/SPEAK]`
tags. Everything outside the tags is internal — for tools, MCP,
memory, future capabilities. The dialogue layer is a streaming
parser that extracts the spoken text from the raw token stream.

```
Claude Code raw stream:
  "I checked the manifest. [SPEAK]The wake phrase is set to
   'hey assistant'.[/SPEAK]"

Dialogue layer emits to TTS:
  "The wake phrase is set to 'hey assistant'."
```

The parser is a streaming state machine: it buffers partial tags
that may be split across tokens and emits completed `[SPEAK]`
blocks as soon as they are closed. If Claude Code omits the
tags entirely, the fallback is to treat the entire response as
spoken text (better than silence). The parser is fully
unit-tested; the system-prompt directive is in the brain's
orchestrator.

### Open-source-first principle is unchanged

The previous draft listed `whisper.cpp / faster-whisper /
Whisper MLX` as candidates for the speech-recognition engine
and `Ollama / llama.cpp / MLX / OpenAI / Anthropic / DeepSeek`
as candidates for the LLM. Those are now obsolete in their
form. The revised list:

| Subsystem           | Choice                                            |
|---------------------|---------------------------------------------------|
| Wake word           | `WakeWordMatcher` (ADR-016), future Core ML      |
| Streaming STT       | `WhisperKit` (Argmax, MIT)                        |
| **Reasoning engine** | **Brain Runtime** (PydanticAI + OpenAI-compatible provider, ADR-026) |
| Dialogue layer      | streaming `[SPEAK]` extractor (this project)      |
| Streaming TTS       | `Kokoro` (hexgrad, Apache-2.0)                    |
| Audio playback      | WebAudio (renderer side)                          |

The "intelligence" row is now the provider-independent Brain Runtime.
The reasoning provider is replaceable behind a thin OpenAI-compatible
client (today MiniMax-M2.7-highspeed). Future local model options (Ollama,
llama.cpp, MLX) are provider swaps, not architectural changes.

---

## Goals

The end-of-Phase-5 user experience:

> The user says the wake phrase → the companion visibly reacts →
> streaming transcription begins → the user finishes speaking →
> the companion visibly thinks → the LLM begins streaming tokens →
> Kokoro immediately starts speaking before generation finishes →
> the avatar lip-syncs naturally → the user interrupts → speech stops
> instantly → the avatar returns to listening → conversation
> continues → the companion returns to idle.

Every engineering decision in this phase optimizes for that single
interaction. The user should never perceive individual systems.

---

## What's shipped in 5.1 (this chunk)

- `apps/shell/src/conversation/types.ts` — the full state
  set, event types, transition maps, manifest config block,
  and the two helper mappers (`mapToRendererState`,
  `mapToIdleStateHint`).
- `apps/shell/src/conversation/ConversationStateMachine.ts` —
  the deterministic FSM. Enforces a transition matrix,
  supports cancellation tokens, fires `state_changed` events
  to subscribers.
- `apps/shell/src/conversation/interfaces.ts` — the
  subsystem Protocols: `IWakeWord`, `ISpeechRecognizer`,
  `ILLM`, `ITTS`, `IAudioPlayer`, `IConversationAnimation`,
  `IConversationBubble`, `IConversationTelemetry`. The
  manager never imports a concrete class.
- `apps/shell/src/conversation/ConversationManager.ts` — the
  orchestrator. Owns the FSM + a per-turn cancellation
  token + a per-turn event bus. Routes state changes through
  the animation + bubble adapters. Implements the
  `wake → listen → think → speak → interrupt` flow with
  timers (silence, thinking cap, TTS timeout) and a
  sentence-boundary TTS chunker.
- `apps/shell/src/conversation/adapters.ts` — bridges the
  existing `AnimationController` (via a new
  `SceneRoot.hintIdleState` method), the existing
  `SpeechBubbleController`, and a new `WebAudioPlayer` for
  the audio side. `ConsoleTelemetry` ships in the box; a
  metrics-pipeline version is a one-line swap.
- `apps/shell/src/conversation/debug/DebugOverlay.tsx` —
  dev-only UI. Lets the user manually click every state and
  watch the avatar's glow + idle hint respond. Enabled via
  `?debug=conv` in the URL or
  `localStorage.assistant.debugOverlay = "1"`.
- `apps/shell/src/companion/SceneRoot.ts` — added
  `hintIdleState(name)` as a public method, mirroring the
  existing `AnimationController.hintIdleState`.
- `apps/shell/src/companion/types.ts` — added an optional
  `conversation?: Record<string, unknown>` field to
  `CompanionPackage` so the manifest can declare the
  conversation block without the renderer having to know
  its shape.
- `apps/shell/src/assets/companions/fantasy_mage/manifest.json`
  — added a `conversation` block with sensible defaults.
- `apps/shell/src/App.tsx` — constructs the
  `ConversationManager` in the boot effect, disposes it
  with the scene, mounts the `DebugOverlay` when the
  debug flag is set.

## Phase 5.2 — single source of truth for conversation state

Before 5.2, `App.tsx` contained an inline `listen("assistant://voice_event")`
handler that called `SceneRoot.setState()` directly for every voice
event. The `ConversationManager` existed in parallel, and any change
to conversation state had to be applied in two places. The two
pipelines could — and did — disagree.

After 5.2, the App.tsx voice-event handler is gone. A new
`TauriVoiceAdapter` owns the IPC subscription and routes every
event to the `ConversationManager`'s public entry points:

| IPC event             | Manager entry point                     |
|-----------------------|------------------------------------------|
| `wake_word`           | `manager.onWakeWord(word, confidence)`   |
| `vad_state` (speech)  | `manager.onVadSpeech()`                  |
| `vad_state` (silence) | `manager.onVadSilence()`                 |
| `stt_partial`         | `manager.onPartialTranscript(transcript)` |
| `stt_final`           | `manager.onFinalTranscript(transcript)`   |
| `tts_start`           | `manager.onTtsStart(voice, hz, gen)`     |
| `tts_audio`           | `manager.onTtsAudio(samples, hz, flush)` |
| `tts_end`             | `manager.onTtsEnd(cancelled)`            |
| `status=ready`        | `manager.setConnected(true)`             |
| `status=disconnected` | `manager.setConnected(false)`            |
| `status=error`        | `manager.setConnected(false)`            |

The scene's renderer is updated **exclusively** through the
`AnimationAdapter` + `SpeechBubbleAdapter` + `WebAudioPlayer`
wired to the manager in 5.1. There is no second path.

A static regression test in `src/App.test.ts` greps App.tsx for
the patterns that would re-introduce the parallel path
(`listen<...>("assistant://voice_event"`, `setState("listening")`,
`sr.onTtsStart(`, etc.) and asserts none of them exist. A
developer who tries to add a shortcut will fail the test.

## Phase 5.3 — Claude Code is the brain + dialogue layer

5.3 establishes Claude Code as the project's permanent
reasoning engine. Every intelligent capability the companion
will ever exhibit flows through Claude Code; nothing bypasses
it. The companion is the body; Claude Code is the brain.

### Architectural changes

- **Removed the generic `ILLM` abstraction.** The earlier draft
  of this document referred to a generic "LLM" that could be
  swapped between Claude / OpenAI / Ollama / etc. That was
  wrong. Phase 5.3 replaces it with `IClaudeCode`, a
  Claude-Code-specific interface. The shell-side manager
  depends on `IClaudeCode`; the brain-side orchestrator uses
  `claude-agent-sdk` to drive Claude Code. There is no
  abstract LLM layer in between.
- **New: the dialogue layer.** A mandatory streaming
  transform between Claude Code's raw output and the TTS.
  Claude Code's system prompt instructs it to wrap every
  user-facing utterance in `[SPEAK]…[/SPEAK]` tags. The
  dialogue layer extracts the spoken text from the raw
  token stream. The user never hears raw implementation
  details unless they explicitly ask.
- **New: shell-side `DialogueLayer`.** A streaming
  `[SPEAK]`-block extractor at `apps/shell/src/conversation/dialogueLayer.ts`.
  It is a deterministic state machine: it buffers partial
  tags that may be split across tokens, emits complete
  blocks as they close, and falls back to the raw buffer
  if Claude Code omits the tags entirely (graceful
  degradation — better than silence).
- **Updated: brain-side orchestrator's system-prompt prefix.**
  Now positions Claude Code as the brain (not a text
  generator) and instructs it to use `[SPEAK]` tags for
  user-facing speech. Pinned by
  `apps/brain/tests/test_dialogue_layer_directive.py` —
  the test fails if the directive is missing or if the
  prompt no longer identifies Claude Code as the
  reasoning engine.
- **New: shell-side `IClaudeCode` interface.** The
  `IClaudeCodeTurnHandle` exposes both `onToken(raw)` and
  `onSpeak(spoken)`. The raw stream is for diagnostics;
  the spoken stream is what TTS consumes.

### Why the dialogue layer is mandatory

The companion must speak like a person. Claude Code reasons
like an engineer. Without the dialogue layer, the user would
hear:

> "I searched the workspace, found the issue in
> AnimationController.ts, applied a patch, restarted the
> application and reran the tests."

With the dialogue layer, the user hears:

> "I found the issue. I've fixed it and everything looks
> good now."

The dialogue layer cannot be turned off. It is the design
contract of the conversational pipeline. A future iteration
may swap the layer's implementation (a small fast model,
regex-based filtering, etc.) but the layer itself is
permanent.

### 5.3 test surface

- 15 new tests for the shell-side `DialogueLayer`
  (`dialogueLayer.test.ts`) — including the "Claude Code
  ignores the directive" fallback and the partial-tag
  streaming case.
- 2 new tests for the brain-side
  `test_dialogue_layer_directive.py` — pinning the
  orchestrator's system-prompt contract.
- The existing 169 shell tests and 69 brain tests
  continue to pass after the rename
  (`ILLM` → `IClaudeCode`,
   `LlmToken` → `ClaudeCodeToken`).
- **Test totals:** 184 shell tests, 69 brain tests,
  all green.

## Phase 5.4 — Claude Code runtime integration (persistent session)

The previous phases established the *interface* of Claude Code
as the brain (`IClaudeCode`) and the dialogue layer as the
mandatory transform between Claude Code and TTS. Phase 5.4 makes
it *real*: the brain owns a single, persistent Claude Code
session that lives for the entire application lifetime. The
shell no longer talks to a placeholder adapter; it talks to a
real, IPC-backed `BrainClaudeCode` that fronts a `claude-agent-sdk`
session managed by the brain's `BrainOrchestrator`.

### Persistent session lifecycle

The brain's `BrainOrchestrator` exposes a `start()` / `run_turn()`
/ `stop()` API. The lifecycle is now:

```
Application starts
   ↓
BrainOrchestrator.start()            ← boots Claude Code ONCE
   ↓                                   captures session_id
ClaudeSDKClient.connect()            ← persistent
   ↓
Conversation continues
   ↓ run_turn(turn) → stream events → speak_delta / claude_code_token
   ↓ run_turn(turn) → stream events → speak_delta / claude_code_token
   ↓ run_turn(turn) → stream events → speak_delta / claude_code_token
   ↓
Application exits
   ↓
BrainOrchestrator.stop()             ← disconnects Claude Code
```

The session_id captured at `start()` is reused for every
`run_turn()`. This is what makes context persistence, future
memory, and multi-turn reasoning possible without a
per-turn subprocess churn.

### Where each responsibility lives

| Concern                | Component                          | Why                                       |
|------------------------|------------------------------------|-------------------------------------------|
| Persistent session     | `BrainOrchestrator.start/stop`     | Owns the `claude-agent-sdk` client        |
| Turn dispatch          | `BrainOrchestrator.run_turn`       | Streams SDK events; folds memory context  |
| Dialogue layer         | `assistant.dialogue.DialogueLayer`  | Runs server-side now (was duplicated)     |
| IPC fan-out            | `assistant.ipc.publisher.Publisher`| Bounded queues; one per shell subscriber  |
| TTS request            | `BrainOrchestrator._shell(tts_*)`  | Drives Kokoro with SPOKEN text            |
| Shell-side routing     | `apps/shell/.../BrainClaudeCode`   | Re-parses `Hello{world}` carriers         |
| Tauri-side forwarding  | `apps/shell/src-tauri/src/ipc.rs`  | New `assistant://claude_code_event` chan  |
| Renderer FSM           | `ConversationManager` (unchanged)  | Owns the avatar state; orthogonal         |

### IPC wire format (5.4)

The brain publishes Claude Code events as `Hello{world:
"type|key=value|..."}` carriers — the same wire format the
existing voice events already use. Examples:

| `world` value                                       | Renderer event           |
|-----------------------------------------------------|--------------------------|
| `claude_code_session_started\|session=…`            | session lifecycle        |
| `speak_delta\|text=Hello\|session=…`                | `speak_delta`            |
| `claude_code_token\|raw=…\|raw_accumulated=…\|index=N` | `claude_code_token`      |
| `claude_code_end\|session=…`                        | turn complete            |
| `claude_code_error\|code=…\|message=…`              | `claude_code_error`      |
| `turn_started\|session=…`                           | (informational)          |
| `turn_completed\|session=…`                         | (informational)          |
| `tool_use\|id=…\|name=…\|session=…`                 | (diagnostic)             |

The Tauri shell's Rust process (`src-tauri/src/ipc.rs`)
parses each `Hello` carrier and forwards it on a new
`assistant://claude_code_event` Tauri channel. The
shell-side `BrainClaudeCode` re-parses the world field
into typed `ClaudeCodeEvent`s and routes them to the
active `IClaudeCodeTurnHandle`.

For user turns, the shell's `BrainClaudeCode` publishes
on `assistant://user_turn`. The Tauri shell relays it
to the brain as a `UserTurnMsg` over the same Unix
socket. The brain's IPC server (`ipc/server.py`) routes
the turn to the registered `BrainOrchestrator.run_turn()`.
The reply is a `Pong`; the actual response events flow
back on the publisher bus.

### Failure recovery

- **Claude Code crash**: the orchestrator's
  `_run_turn_safely` wrapper catches the exception,
  logs it, and emits a `claude_code_error` event so the
  shell can transition to `Error` state.
- **Brain disconnect**: the `TauriVoiceAdapter` watches
  for `BrainStatus{state: "disconnected"}` and forces
  the FSM into `Disconnected`. A reconnection publishes
  `BrainStatus{state: "ready"}` and the FSM returns to
  `Idle`. The persistent session_id is preserved.
- **Stale events**: every event carries a session id;
  the shell drops events that don't match the active
  session. Generation ids on user turns prevent the
  shell from opening a turn on a stale generation.
- **Empty / malformed turns**: empty turns are a no-op;
  malformed events are dropped with a console warning
  (`[claudecode] unknown event type in world: …`).

### Interrupt semantics

`interrupt()` propagates to `ClaudeCodeBackend.interrupt()`
without killing the session. The orchestrator's session_id
is preserved across interrupts; the next user turn reuses
it. The shell's `BrainClaudeCode` exposes a `cancel()`
method on the turn handle that calls the brain's
interrupt path; the brain's `run_turn` returns the
in-flight events and the orchestrator emits a
`claude_code_error` with code `cancelled`.

### 5.4 test surface

- 18 shell tests for `BrainClaudeCode` (routing, the
  world-field parser, drop-on-error, drop-on-unknown,
  wire-format end-to-end).
- 3 shell tests for late-bound `claudeCode` injection
  (`__test__setClaudeCode`).
- 19 brain tests for `assistant.dialogue.DialogueLayer`
  (`test_dialogue_layer.py` — the Python port of the
  shell-side dialogue layer).
- 7 brain tests for `UserTurnMsg` dispatch
  (`test_user_turn_dispatch.py`).
- 10 brain tests for the persistent-session contract
  (`test_persistent_session.py`).
- **Test totals:** 205 shell tests, 105 brain tests,
  all green.

### What is NOT in 5.4 (deferred)

- Automatic restart of a crashed Claude Code process.
  5.4 emits a clean error event; a future chunk can
  build a supervised restart loop. The current
  behaviour is correct: the avatar enters `Error`,
  the user is informed, and the user can recover by
  re-firing the wake phrase (which clears the error).
- A richer typed envelope (e.g. JSON `payload` instead
  of `world: "key=value|…"`). The existing wire
  format is a deliberate constraint — the brain
  publishes via `Hello` for backward compatibility
  with the audio events. A future chunk can introduce
  a new envelope without breaking the existing
  Tauri-side routing.
- Cross-process conversation pipeline mirroring. The
  brain-side `BrainOrchestrator` is the single source
  of truth for turns; the shell's `ConversationManager`
  is the single source of truth for the FSM. A future
  "brain-side ConversationManager" project would
  replicate the FSM in Python so non-Tauri clients
  (e.g. a CLI) could drive the same pipeline.

## Phase 5.5 — provider-independent Brain Runtime + real-time pipeline

Phase 5.5 replaces Claude Code with the provider-independent Brain
Runtime (see `docs/BRAIN_RUNTIME.md` and ADR-026) and makes the whole
conversational pipeline stream:

- **Reasoning.** `PydanticAgentBackend` (PydanticAI) replaces
  `ClaudeCodeBackend` behind the same `AgentBackend` Protocol. The
  provider is a thin OpenAI-compatible client pointed at MiniMax-M2.7-highspeed.
  No vendor-specific code exists above the backend layer.
- **Streaming speech.** `StreamingTtsRunner` synthesises each complete
  sentence the moment it closes and publishes `TtsAudio` immediately —
  the avatar begins speaking before generation completes. One
  `TtsStart`/`TtsEnd` per turn keeps the shell's audio-session
  invariant. (ADR-027.)
- **Phoneme-driven lip sync.** Kokoro phonemes are mapped to ARKit
  viseme indices per ~20 ms and carried on `TtsAudio.visemes`; the
  renderer's `WebAudioPlayer` schedules them in sync with playback and
  `AvatarController` applies the correct mouth shape per viseme.
- **Barge-in.** The shell stops local audio instantly and sends
  `InterruptMsg` via the new `brain_cancel_turn` Tauri command; the
  brain cancels the reasoning stream and the streaming TTS worker. No
  queued audio plays after the interrupt.
- **Shell→brain turn path fixed.** User turns route through the
  `brain_send_turn` Tauri command (the legacy `assistant://user_turn`
  event path never reached the brain).

### 5.5 test surface

- **Brain:** +25 tests (`test_pydantic_backend.py`, `test_streaming_tts.py`,
  `test_interrupt_dispatch.py`) covering the think stripper, StreamEvent
  adaptation, cancellation, MCP pruning, the streaming runner's
  session contract, and interrupt dispatch. Totals: **130 passing.**
- **Shell:** +8 tests (`visemeSync.test.ts`, BrainClaudeCode transports)
  covering the viseme→mouth mapping, audio-synced viseme scheduling, and
  turn/cancel transport routing. Totals: **213 passing.**

## Phase 6 — conversational polish (continuous mode, memory, talking animation)

### 6.1 Continuous conversation sessions

Before Phase 6 the user had to say the wake phrase before *every*
request. Now the wake phrase is required only to begin a conversation:

- `ConversationSessionManager` (shell) tracks an Active session.
  `onWakeWord()` activates it; every interaction (VAD speech, STT
  partial/final, barge-in) resets the inactivity timer.
- While Active, `onVadSpeech()` in Idle auto-wakes straight into
  Listening — no wake phrase.
- After `sessionTimeoutMs` (default 8 min, configurable via the manifest)
  the session expires: the manager returns to Idle, re-arms the wake
  word, and emits `session_expired`.

See `docs/CONVERSATION_SESSION.md`.

### 6.2 Memory

The brain's `MemoryManager` composes Profile (durable user facts),
Episodic (recent + semantically-relevant history) and Working
(session-scoped, cleared on expiry) memory behind one
provider-independent facade. See `docs/MEMORY_ARCHITECTURE.md`.

### 6.3 Speaking animation

The idle state machine now **holds** conversational states:

- `IdleStateMachine.holdState(name)` pins the machine in a talking /
  listening / thinking state — its duration never expires mid-sentence.
- `releaseHold()` (on returning to Idle) lets the weighted-random idle
  library resume.
- `AnimationController.setState()` calls the hold on Speaking/Listening/
  Thinking and releases on Idle. Talking is the PRIMARY motion; idle is
  only subtle secondary motion.
- Talking states rotate per utterance across the declared `talking_*`
  states so consecutive sentences don't reuse the exact same clip pool.

## Phase 7 — conversational polish (persona, memory, interruptions, flow)

Phase 7 refines the conversational experience so the assistant feels like a
long-term desktop companion rather than a generic language model. No new
capabilities — everything is personality, memory, and pacing.

### 7.1 MiniMax-M2.7-highspeed (ADR-032)

The reasoning provider migrates from MiniMax-M3 to **MiniMax-M2.7-highspeed**
(the low-latency M2.7 variant, ~100 tps, 204,800-token context, same quality
as M2.7). Same OpenAI-compatible endpoint (`https://api.minimax.io/v1`); only
`model` changes. Key behavioural difference discovered: **M2.x cannot disable
thinking** — `thinking: {"type": "disabled"}` is accepted but ignored, so
`<think>` blocks stay in the content stream. The backend's streaming
`_ThinkStripper` is now the PRIMARY defence (it was a safety net on M3), and
message history preserves the think content exactly as the provider requires.

### 7.2 Layered persona (ADR-033)

The one-block system prompt is replaced by a **layered, data-driven persona**
(`assistant.persona.Persona`) rendered from config:

`System Identity → Personality → Behaviour → Speech Style → Memory` (see
`docs/BRAIN_RUNTIME.md` §Layered persona). The personality originates at the
system-prompt level; the dialogue layer remains a speech-only cleanup that
extracts `[SPEAK]` blocks and strips internal `[MEMORY]` notes.

### 7.3 Memory extraction + retrieval (ADR-034)

- **Extraction**: the persona's Memory layer instructs the model to emit
  internal `[MEMORY]` notes (never in `[SPEAK]`) when it notices a durable
  fact. `assistant.memory.extraction` parses them (tolerating compound
  `|`-separated blocks); `MemoryManager.remember_notes` applies a hard
  allowlist (category + confidence floor + sane length) before persisting.
  The dialogue layer strips `[MEMORY]` so a note can never be spoken — even
  via the no-`[SPEAK]` fallback.
- **Retrieval**: semantic hits are now relevance-filtered (cosine floor),
  deduped against recent turns, and capped; conversation turns are
  chunk-indexed into the semantic store on write, so cross-session recall
  actually works. Unrelated memories never flood the context.

### 7.4 Interruption + flow

- Barge-in now works **during Thinking**: the FSM allows `Thinking →
  Interrupted` (previously the user's speech during reasoning was ignored
  and the follow-up lost).
- Stale sentences queued while a TTS session was opening are dropped on
  interrupt — the old response never plays after a barge-in.
- The accumulated spoken text resets on each new Listening, so the speech
  bubble and reply start clean every turn.
- **Echo protection (ADR-037)**: passive capture has no AEC, so in noisy
  rooms the mic hears our own TTS and VAD fires "speech". `onVadSpeech` in
  Speaking/Thinking now checks `isSelfSpeechActive()` and does NOT barge in
  while we're speaking (or within the post-speech suppression window) —
  the full response always plays out. A real interrupt (explicit
  `interrupt()`) still works and clears the suppression.

## What's queued (5.3+)

- The shell-driven LLM path (`ILLM` adapter) — the
  ConversationManager already supports it; the existing
  `FakeLLM` in the 5.1 test suite exercises the
  LLM-driven path. A real shell-side LLM client (e.g.
  wrapping `claude-agent-sdk` for in-process calls) is
  5.3+ work.
- The shell-driven TTS path (`ITTS` adapter) — same
  status as the LLM. The 5.2 `TauriVoiceAdapter` handles
  the brain-driven path today; the manager's `ITTS` /
  `IAudioPlayer` split lets a future chunk flip the
  TTS to the shell without touching the adapter.
- Sentence-boundary tuning — the current `segmentSentences`
  splits on `.!?\n` and keeps the trailing partial. It
  is naive (no abbreviation awareness). A future
  chunk will swap it for a more conservative splitter.
- Viseme extraction from PCM — the 5.2 audio pipeline
  plays chunks but does not extract visemes. The
  existing `LipSync` module on the companion side
  already does phoneme → viseme; a future 5.3 chunk
  will wire it to the brain's TTS audio stream.
- Cross-process conversation pipeline — the
  ConversationManager today lives entirely in the
  shell. A brain-side mirror is a future project
  tracked under `apps/brain/src/assistant/conversation/`.



```
┌─────────────────────────────────────────────────────────────────────┐
│  Swift Audio Bridge (apps/audio-bridge)                             │
│   • AVAudioEngine passive input tap (no VPIO — ADR-028)             │
│   • Silero VAD                                                     │
│   • openWakeWord / WakeWordMatcher (ADR-016)                        │
│   • WhisperKit streaming STT (Core ML, ANE)                         │
└──────────────────────────┬──────────────────────────────────────────┘
                           │ assistant://voice_event
                           │ (VadState | WakeWord | SttPartial |
                           │  SttFinal | SttEnd)
                           ▼
┌─────────────────────────────────────────────────────────────────────┐
│  Python Brain (apps/brain)                                          │
│                                                                     │
│   ┌──────────────────────────────────────────────────────────────┐  │
│   │  ConversationManager (new)                                   │  │
│   │   • conversation state machine                               │  │
│   │   • cancellation token per turn                              │  │
│   │   • event bus → orchestrator subscribers                     │  │
│   └──────────┬───────────────────────────────────────────────────┘  │
│              │                                                      │
│   ┌──────────┴──────────┐   ┌──────────────┐   ┌────────────────┐   │
│   │  ILLM (streaming)   │   │  ITTS (Kokoro)│   │ IMicrophone /  │   │
│   │  AgentBackend-shape │   │  sentence-    │   │ IAudioPlayer   │   │
│   │  protocol today    │   │  chunk stream │   │  (new in 5.2)  │   │
│   └──────────┬──────────┘   └──────┬───────┘   └───────┬────────┘   │
│              │                      │                   │           │
└──────────────┼──────────────────────┼───────────────────┼───────────┘
               │                      │                   │
   assistant://llm_event      assistant://tts_event    PCM chunks
   (token deltas)            (TtsStart | TtsAudio |   over IPC
                              TtsEnd)
               │                      │                   │
               ▼                      ▼                   ▼
┌─────────────────────────────────────────────────────────────────────┐
│  Tauri Shell (apps/shell)                                           │
│                                                                     │
│   ┌──────────────────────────────────────────────────────────────┐  │
│   │  ConversationOverlay (new thin coordinator on the shell side)│  │
│   │   • subscribes to conversation events from the publisher    │  │
│   │   • routes them into the existing controllers                │  │
│   └──────────┬───────────────────────────────────────────────────┘  │
│              │                                                      │
│   ┌──────────┴──────────┐   ┌───────────────┐   ┌───────────────┐   │
│   │ AnimationController │   │ SpeechBubble  │   │ AudioPlayer   │   │
│   │ (state hints)       │   │ Controller    │   │ (WebAudio)    │   │
│   └──────────┬──────────┘   └───────┬───────┘   └───────┬───────┘   │
│              │                      │                   │           │
│              ▼                      ▼                   ▼           │
│         IdleStateMachine       SpeechBubble          Speakers       │
│         (crossfades)           (DOM overlay)                       │
│                                                                     │
│   ┌──────────────────────────────────────────────────────────────┐  │
│   │  AvatarController / EffectsController (existing)             │  │
│   │   • state-driven glow + mood expression                      │  │
│   └──────────────────────────────────────────────────────────────┘  │
└─────────────────────────────────────────────────────────────────────┘
```

The ConversationManager is the **only** new coordinator on the brain
side. Everything else in the diagram either already exists (WhisperKit,
Kokoro, AgentBackend, the publisher bus) or is a thin shell-side router
that calls into the existing controllers.

---

## ConversationManager (brain)

Single composition root for the conversation loop. Owns the state
machine, a per-turn cancellation token, and an internal event bus.

### Responsibilities

- own the conversation state machine
- issue cancellation tokens when the user interrupts or the wake word
  resets
- route `voice_event` (VAD, wake, STT partial / final / end) into state
  transitions
- request streaming LLM turns via the existing `AgentBackend` Protocol
- segment the LLM token stream into sentence chunks and request TTS
  synthesis per chunk
- emit `assistant://llm_event` and `assistant://tts_event` so the
  shell can drive animation, lip sync, and the speech bubble
- surface human-readable state to the existing state-driven glow
  system (already consumes a `state` field on the companion)
- never block on speech recognition, LLM, or TTS — all three are
  streaming and cancellable

### What it does NOT do

- it does not implement Whisper, Kokoro, or any LLM client
- it does not know about VRM, three.js, or DOM
- it does not call `vrm.scene.scale` or any other renderer-internal API
- it does not store long-term memory (that's `MemoryStores`)

### Interface sketch (illustrative, not final)

```ts
// TypeScript shape on the shell side; the Python side mirrors it.
interface IConversationManager {
  // Push an audio frame coming from the Swift audio bridge.
  ingestAudioFrame(frame: AudioFrame): void;
  // Push a voice event (VAD, wake, STT partial / final / end).
  ingestVoiceEvent(ev: VoiceEvent): void;
  // Force-cancel the current turn (e.g. wake word reset).
  interrupt(reason: InterruptReason): Promise<void>;
  // Subscribe to conversation events (state change, partial transcript,
  // LLM token, TTS audio chunk, TTS end).
  subscribe(handler: ConversationEventHandler): Unsubscribe;
  // Current state — exposed for diagnostics and for the glow / mood
  // expression on the avatar.
  getState(): ConversationState;
}
```

The Python-side `ConversationManager` mirrors the same shape over
asyncio. Both are thin orchestrators; all heavy work is delegated.

---

## Conversation state machine

```
                    ┌─────────────────────────────────────────┐
                    │                                         │
                    ▼                                         │
              ┌──────────┐  wake word fired    ┌──────────┐   │
              │   Idle   │ ──────────────────▶ │Wake      │   │
              └────┬─────┘                     │Detected  │   │
                   ▲                           └────┬─────┘   │
                   │  turn end + cooldown          │         │
                   │                                ▼         │
                   │                          ┌──────────┐    │
                   │                          │Listening │    │
                   │                          └────┬─────┘    │
                   │                               │         │
                   │           speech end /         │         │
                   │           silence timeout      ▼         │
                   │                          ┌──────────┐    │
                   │                          │Thinking  │    │
                   │                          └────┬─────┘    │
                   │                               │         │
                   │                    first TTS audio        │
                   │                               ▼         │
                   │                          ┌──────────┐    │
                   │                          │Speaking  │    │
                   │                          └────┬─────┘    │
                   │                               │         │
                   │            user speaks /      │         │
                   │            barge-in           │         │
                   │                               ▼         │
                   │                          ┌────────────┐  │
                   │                          │Interrupted │──┘
                   │                          └────────────┘
                   │                               │
                   │                          (→ Listening)
                   │
              ┌────┴────────┐
              │Muted/Sleep- │
              │ing/Error/   │   (orthogonal; can be entered from
              │Disconnected │    any state via manager API)
              └─────────────┘
```

States: `Idle`, `WakeDetected`, `Listening`, `Thinking`, `Speaking`,
`Interrupted`, plus orthogonal `Muted`, `Sleeping`, `Error`,
`Disconnected`. Future states (`ScreenUnderstanding`, `ToolExecution`,
`Planning`, `Coding`) are explicitly out of scope for Phase 5; the state
machine is shaped so they can be added without breaking the
`ConversationState` enum.

### Per-state responsibilities

| State | Avatar behaviour | Mic / STT | LLM | TTS | Bubble |
|---|---|---|---|---|---|
| Idle | idle library, blink, eye drift | wake word only | — | — | hidden |
| WakeDetected | tiny "acknowledge" hint (eyes widen) | opening | — | — | hidden |
| Listening | `listening` state hint to `IdleStateMachine` | streaming partials | — | — | partial transcript |
| Thinking | `thinking` state hint, ~250 ms cap | muted | streaming | — | "thinking…" pulse |
| Speaking | `talking_relaxed` / `talking_explaining` etc. | wake word only | streaming | streaming | streaming response |
| Interrupted | crossfade back to `listening` | resumes | cancelled | cancelled | frozen, then hidden |
| Muted | idle | disabled | — | — | hidden |
| Sleeping | subtle slower idle | disabled | — | — | hidden |
| Error | `error` glow + expression | depends on cause | — | — | friendly one-liner |

The animation state hint is a *suggestion*. The `IdleStateMachine`
honours it (via `hintNextState`) but may still pick a different
clip from the same pool if it makes the body feel more natural. The
`bodyOwnedByMixer` flag in the avatar controller continues to keep the
procedural layer from clobbering the active VRMA pose (see the
gotcha entry in `MEMORY.md`).

---

## Per-subsystem choices (open-source-first)

For every subsystem, Phase 5 prefers a mature open-source project. The
list below names the chosen one and the rationale. Swapping is allowed
without touching the `ConversationManager` — each subsystem is behind
a Protocol / interface.

| Subsystem | Choice | Rationale | Notes |
|---|---|---|---|
| Wake word | existing `WakeWordMatcher` consuming WhisperKit partials (ADR-016) | already wired; no extra Core ML port needed | future swap to Core ML `openWakeWord` is a Protocol-level change |
| Streaming STT | Argmax's `WhisperKit` | already in the Swift audio bridge, Core ML + ANE, partials every ~300 ms | partial → final → end-of-speech already published |
| LLM | existing `AgentBackend` Protocol + `ClaudeCodeBackend` | already streams via `ClaudeSDKClient.receive_messages()` | add a streaming-only `ILLMStream` slice if/when the SDK gains a chunk-by-chunk API |
| TTS | `hexgrad/Kokoro` (Apache-2.0) | already in `apps/brain/src/assistant/tts/` via `KokoroTtsService` | extend to sentence-chunk streaming; cancellation through existing `TtsDispatcher` |
| Audio playback | new thin WebAudio layer in the renderer | simple enough; no need for an external library | cancellable; gapless; one queue per turn |
| Microphone | new `IMicrophone` Protocol on the brain | bridges to the existing Swift audio bridge's `AudioFrame` events | device selection deferred |

The runtime philosophy is "integrate, don't reinvent." Every dependency
chosen in this list was already part of the project at the start of
Phase 5 except the renderer-side audio playback layer, which is a small
WebAudio wrapper and not a new dependency.

---

## Interruption (barge-in)

Barge-in is a first-class state transition, not a hack.

Trigger sources (any of):

- VAD detects speech start while in `Speaking`
- Wake word fires (resets the loop from any state)
- The user activates a manual key combo (Phase 5 ships no key; the
  interface is there for future work)
- The LLM stream returns a `turn_completed` event

Action sequence on barge-in:

1. `ConversationManager.interrupt(reason)` issues a cancellation token
2. The TTS dispatcher stops synthesis, drops queued audio chunks
3. The renderer-side `AudioPlayer` stops the current buffer and clears
   the queue
4. The LLM stream is cancelled (Protocol-level; implementation depends
   on backend)
5. The state machine transitions to `Interrupted`
6. `Interrupted` blends back to `Listening` in ≤ 1 frame
7. STT partials resume; if VAD fired the barge-in, the user's voice
   is already in the partial buffer

No queued audio ever plays after the barge-in. The assistant never
finishes its sentence after the user interrupts.

---

## State → visual mapping

The existing `stateGlow` block in the manifest already defines a
glow colour per state. Phase 5 keeps that block and reuses it
verbatim:

```
"stateGlow": {
  "idle":      { "color": "#000000", "intensity": 0.0 },
  "listening": { "color": "#7af6ff", "intensity": 0.55 },
  "thinking":  { "color": "#b088ff", "intensity": 0.55 },
  "speaking":  { "color": "#ffb78a", "intensity": 0.45 },
  "error":     { "color": "#ff6b8a", "intensity": 0.7 }
}
```

Phase 5 adds the wiring so the `ConversationManager` is the single
source of truth that publishes the state, and the existing
`EffectsController` (already in the shell) consumes it through the
companion's `stateGlow` map. No new fields required.

---

## Manifest changes (delta)

Phase 5 is mostly a code change, not a manifest change. The existing
companion `manifest.json` already declares the conversational skeleton
through the `animationSet.idleLibrary` block — `talking_relaxed`,
`talking_explaining`, `talking_happy`, `talking_serious`, `listening`,
`acknowledging`, `greeting`, `small_nod` states are pre-declared with
`weight: 0` so they light up the moment a talking-specific VRMA is
dropped in.

The only new manifest block Phase 5 adds is `conversation`:

```jsonc
"conversation": {
  "wakePhrase": "hey assistant",
  "silenceTimeoutMs": 2000,
  "thinkingCapMs": 20000,
  "bubbleMaxChars": 96,
  "personalityHints": ["calm", "warm"]
}
```

All fields are optional; defaults are baked into
`ConversationManager`. New companions can ship a new personality
without code changes.

---

## What Phase 5 deliberately does NOT do

- OCR / screen understanding → Phase 6
- Desktop automation (AppleScript) → already wired in Phase 2, not
  extended here
- Memory writes from conversation → future phase (the conversation
  reads memory; it does not write knowledge facts yet)
- Planning / tool execution / autonomous behaviour → explicitly
  out of scope
- Multiple companions / multi-modal input → future
- A custom speech recognition engine → the spec mandates "research
  first, integrate, do not reinvent." WhisperKit is already there.
- A custom LLM client → `AgentBackend` Protocol already exists.

---

## Manual test plan — Phase 5.1

The 5.1 chunk ships a state machine + adapters + a debug
overlay. None of the real voice subsystems are wired yet,
but the visible behaviour can be exercised end-to-end.

### Setup

```bash
# 1. Launch the dev shell (your normal command).
./scripts/dev.sh
# 2. The companion boots; the avatar stands on its island
#    with the head visible.
```

### Enable the debug overlay

Pick one:

- **URL flag**: append `?debug=conv` to the launch URL, OR
- **localStorage flag** in the WebView devtools console:
  ```js
  localStorage.setItem("assistant.debugOverlay", "1");
  ```
  then refresh the WebView.

A small dark panel appears in the top-left corner of the
companion window. It shows the current state, the current
turn generation, and a grid of buttons.

### What to verify (each test ends with: return to Idle)

| # | Action | Expected visible behaviour |
|---|---|---|
| 1 | Click **Listening** from Idle | Avatar glow turns blue (the existing `stateGlow.listening` colour). The idle state machine receives a `hintIdleState("listening")` and (if a `listening` VRMA is in the companion's `animationSet.idleLibrary`) crossfades into it. |
| 2 | Click **Thinking** from Listening | Avatar glow turns purple. The thinking idle hint fires. |
| 3 | Click **Speaking** from Thinking | Avatar glow turns golden. The talking_relaxed hint fires. |
| 4 | Click **Idle** from any state | Glow returns to the idle (black / no glow) state. The idle hint is cleared and the random crossfade resumes. |
| 5 | Click **Muted** | Glow returns to idle, but the audio output is suppressed (if the manager was driving a TTS session). |
| 6 | Click **Sleeping** | Glow returns to idle; the wake word detector is stopped (no effect in 5.1 since no wake word is wired). |
| 7 | Click **Error** | Glow turns red. The avatar visibly acknowledges the error. |
| 8 | Click **Disconnected** | Same as Error (mapped to the renderer `error` state). |
| 9 | Click **partial: hello** in Listening | The speech bubble fades in showing "hello…" |
| 10 | Click **final: hello** in Listening | The bubble freezes on "hello", the state transitions to Thinking, then (because no LLM is wired in 5.1) falls back to Idle after ~200 ms. |
| 11 | Click **interrupt** mid-Listening | Forces the FSM through `Listening → Interrupted → Listening`. Visible only as a brief state change in the overlay's state field. |
| 12 | Click **mute toggle** in Speaking | State machine hops Speaking → Muted; audio path is interrupted. |
| 13 | Click **connect toggle** | State machine hops between Idle and Disconnected. |
| 14 | Click **sleep toggle** | State machine hops between Idle and Sleeping. |

### What's NOT in 5.1 (visible but not-yet-functional)

- The **partial: hello** button pushes a synthetic partial
  transcript. The speech bubble fades in but the avatar
  does NOT actually start listening (no STT is wired).
- The **final: hello** button pushes a synthetic final
  transcript. The state transitions to Thinking, then
  immediately to Idle (no LLM is wired to stream tokens).
- The **interrupt** button cancels the current turn but
  has no audible effect (no TTS is playing).
- The **mute / sleep / connect toggle** buttons change
  state but the corresponding subsystems are stubs.

The overlay is the verification surface for 5.1. If every
state button visibly produces the expected glow + idle
hint + speech bubble behaviour, the state machine + state
mapping + animation integration + bubble integration are
all working as designed.

## Open questions (tracked, not blocking)

- **Sentence segmentation.** Kokoro is happy to synthesise a single
  long utterance; the LLM is happier if it gets to stream in smaller
  chunks. The trade-off is "audio starts earlier" vs "more pieces to
  cancel." Phase 5 ships with a simple sentence-boundary splitter and
  re-evaluates after first dogfood.
- **Personality variation.** Hooks exist (`personalityHints` block,
  randomised LLM temperature, randomised talking state weight) but
  the actual phrase-level variation is post-Phase 5.
- **Cross-companion language.** The current companion is English-only.
  Wake word, ASR language, and Kokoro voice are all English. Other
  languages are out of scope until the core conversation loop is
  stable.

---

## See also

- [`ARCHITECTURE.md`](ARCHITECTURE.md) — process topology and module map
- [`ROADMAP.md`](ROADMAP.md) — current and next milestones
- [`COMPANION.md`](COMPANION.md) — companion manifest reference
- [`PERFORMANCE.md`](PERFORMANCE.md) — latency budgets (Phase 5 numbers
  in the next column)
- [`DECISIONS.md`](DECISIONS.md) — every ADR
