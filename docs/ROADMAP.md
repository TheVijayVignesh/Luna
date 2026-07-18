# Roadmap

Ordered milestones. No dates (we follow quality, not deadlines).

## Completed

**Phase 0 — Scaffold.** ✅
- Project tree, .gitignore, LICENSE, README, CLAUDE.md
- docs/ARCHITECTURE.md, DECISIONS.md, ROADMAP.md, PERFORMANCE.md
- installer (Brewfile, bootstrap.sh state-driven)
- apps/brain skeleton (uv project, IPC server, AgentBackend Protocol)
- apps/shell skeleton (Tauri 2 + Vite + React, floating panel)
- scripts/dev.sh, smoke-test.sh, phase1-smoke.sh

**Phase 1 — Voice chain.** ✅
- Swift audio bridge (Argmax's `WhisperKit`, MIT, Core ML, Apple Neural Engine)
- AVAudioEngine passive input tap (VPIO opt-in only — ADR-028) + 16 kHz mono Float32 resampler
- Energy + ZCR + flux VAD with hysteresis
- `WakeWordMatcher` that consumes WhisperKit partial transcripts in-place
  (ADR-016); openWakeWord Core ML port deferred to a later phase
- Brain voice orchestrator with publisher-bus fan-out
- Tauri shell subscribes via `assistant://voice_event` + renders live transcripts
- `scripts/phase1-smoke.sh` verifies VadState / WakeWord / SttPartial / SttFinal
  cross the wire end-to-end

**Phase 2 — Claude + memory + AppleScript.** ✅
- **M1** `ClaudeCodeBackend` (real `claude-agent-sdk` ≥ 0.2.128) behind the
  `AgentBackend` Protocol; streaming via `ClaudeSDKClient.receive_messages()`;
  hooks wired via `ClaudeAgentOptions(hooks=…)`; heartbeat / restart watchdog.
- **M2 Memory** three stores behind `MemoryStores` — `SQLiteEpisodicStore`
  (WAL), `LanceDBSemanticStore`, `LanceDBKnowledgeStore` (with
  `InMemoryKnowledgeStore` for tests). `HashingEmbedder` for tests,
  `BgeSmallEmbedder` (lazy-loaded) for prod.
- **M3 MCP + AppleScript + permissions** `McpRegistry` ships the curated
  Apple entry by default; `evaluate(...)` runs the permission policy on every
  tool call; orchestrator also enforces policy in addition to the SDK
  `PreToolUse` hook (defense in depth).
- **M4 End-to-end** `BrainOrchestrator.run_turn()` is the single composition
  root; integration test exercises the full production flow with a stub
  backend.

**Phase 3 — TTS + VRM avatar + lip sync.** ✅
- **M1 Kokoro TTS** `KokoroTtsService` (production) + `StubTtsService`
  (tests) + a protocol-shaped `TtsService` interface. The orchestrator wires
  synthesis through `TtsDispatcher`, which publishes `TtsStart` / `TtsAudio` /
  `TtsEnd` events on the publisher fan-out. Stub fallback when the model
  isn't installed.
- **M2 VRM avatar + lip sync** `VRMRenderer` (Three.js + procedural head
  Phase 3.2; pluggable to `@pixiv/three-vrm` in Phase 4), `LipSync`
  (Preston-Blair phoneme → ARKit viseme mapping + audio-amplitude
  fallback), `IdleSystem` (breathing + blink + head sway). The Tauri shell
  mounts a `<canvas>` driven by these; `assistant://voice_event` `tts_*`
  events drive both WebAudio playback and the viseme stream.

**Phase 4 — Holographic + idle + desktop polish.** ✅
- **4.1 Real VRM integration** `@pixiv/three-vrm` v3 + `GLTFLoader` +
  `VRMLoaderPlugin`, real CC0 humanoid loaded from
  `apps/shell/src/avatar/models/sample.vrm`. Procedural head kept as the
  brief fallback if loading fails.
- **4.2 Holographic material** custom `ShaderMaterial` with fresnel rim,
  scanlines, chromatic aberration. Replaces the procedural head's
  `MeshStandardMaterial` and decorates the real VRM's mesh.
- **4.3 Advanced idle system** `IdleSystem` (breathing, blink, saccade,
  weight-shift, head sway, pitch) + state machine (`neutral` / `listening` /
  `thinking` / `speaking`).
- **4.4 Desktop polish** `monitor.rs` enumerates `NSScreen`s with stable
  `CGDirectDisplayID`; `store.rs` persists the position *with* the monitor
  and clamps to the visible frame on restore; `silhouette.rs` +
  `click_through.rs` install a runtime `AssistantPanel` NSWindow subclass
  whose `hitTest:` override consults a low-res alpha mask published by the
  renderer; `panel.rs` applies rounded corners; `vibrancy.rs` adds
  corner-clipped `NSVisualEffectView` with state tracking on focus;
  `supervisor.rs` adds SIGTERM-before-SIGKILL shutdown and a 5-second
  early-exit watcher; `VRMRenderer.ts` caps DPR at 1.75, listens for
  `webglcontextlost/restored`, publishes the silhouette mask every 200 ms,
  and disposes every geometry / material / texture on unmount; `App.tsx`
  restricts the drag region to the avatar circle and debounces position
  persistence on `mouseup`.

**Phase 4.5 — Asset-driven companion redesign.** ✅
- Renderer split: thin `Renderer` (three.js wrapper) + composition
  `SceneRoot` that owns independent controllers (`AvatarController`,
  `StandController`, `LightingController`, `EffectsController`,
  `MouseInteractionController`, `AnimationController`,
  `SpeechBubbleController`). No controller knows about any other beyond
  the typed output channels the `AnimationController` wires.
- Asset-driven: each companion is a self-contained package under
  `assets/companions/<id>/` with its own `manifest.json` describing the
  avatar, stand, voice, animations, state glow, and bubble timing. The
  global manifest picks the active companion. `ConfigurationManager`
  resolves Vite-imported URLs and serves a fully-typed `CompanionPackage`
  to every controller.
- Window: borderless, per-pixel transparent, no rounded corners, no
  vibrancy. The panel is sized 320×460; the position persists to the Tauri
  store and defaults to bottom-right of the primary monitor on first launch.
- State → visual: stand glow (cyan listening, purple thinking, red error),
  state-tinted accent light, mood expression, head lean. No text labels;
  the avatar communicates its state through animation only.
- Idle: `IdleSystem` (breathing + blink + head sway + eye drift) +
  `MicroBehaviors` library layered on top every 20–60 s. Mouse gaze: the
  avatar looks at the cursor when it is within `mouseInfluence.radiusPx`
  of the panel, smoothly returns to neutral when it leaves.
- Speech bubble: small, semi-transparent, rounded, two-line-max, auto-sizes,
  fades in on TTS start + out on TTS end, with a safety auto-hide timer.
  The only permanent UI element is the avatar.
- Procedural stand fallback: if the companion's `stand.glb` is missing,
  the `StandController` builds a procedural stand (`procedural_rune`,
  `procedural_pedestal`, or `procedural_crystal`) so the avatar always has
  something to stand on.
- Idle animation library: the companion's `animationSet.idleLibrary`
  declares a state machine (relaxed / look_around / thinking / stretch /
  cute_personality) with random crossfades between VRMA clips. The
  `IdleStateMachine` honors the `bodyOwnedByMixer` flag so the procedural
  layered system never clobbers the active VRMA pose. See
  `docs/CONVERSATION.md` for the full extension list (listening / talking /
  greeting / acknowledging states are pre-declared but weight 0 so they
  light up the moment a talking VRMA is dropped in).

## Next

**Phase 5 — Conversational Companion.** Goal: turn the desktop character
from "a thing that exists" into "a thing you can naturally talk to." Wake
phrase → listening → streaming STT → thinking → streaming LLM → streaming
Kokoro TTS → lip sync → barge-in → idle. Every subsystem must already
exist as a stub or be added behind a clean interface — no implementation
leak across module boundaries.

Sub-phases:

- **5.0 Foundation** update documentation (this file + ARCHITECTURE +
  CONVERSATION) to describe the new pipeline; lock the
  `ConversationManager` interfaces. ✅
- **5.1 ConversationManager** the central orchestrator. Owns the
  conversation state machine, cancellation tokens, event bus. No
  speech / TTS / LLM code in this module — it talks to interfaces. ✅
- **5.2 Voice pipeline** wire wake word + STT + TTS events through
  the manager; remove the parallel `App.tsx → SceneRoot.setState()`
  path so the manager is the single source of truth. Includes the
  `TauriVoiceAdapter`, the `IEventBus` abstraction, the new
  `onTtsStart` / `onTtsAudio` / `onTtsEnd` / `onVadSpeech` /
  `onVadSilence` entry points, and a static regression test
  (`App.test.ts`) that fails if the parallel path comes back. ✅
- **5.3 Claude Code is the brain + dialogue layer** establish
  Claude Code as the project's permanent reasoning engine. Remove
  the generic `ILLM` abstraction; replace with `IClaudeCode`.
  Add a streaming `IDialogueLayer` that extracts `[SPEAK]…[/SPEAK]`
  blocks from Claude Code's raw output. Update the brain's
  orchestrator system-prompt prefix to instruct Claude Code
  to wrap user-facing speech in `[SPEAK]` tags. Update all
  shell-side tests. The brain-side TTS continues to drive
  audio playback; the shell-side manager applies the dialogue
  layer locally (a future 5.4 may push it to the brain). ✅
  - New: `apps/shell/src/conversation/dialogueLayer.ts` (the
    streaming `[SPEAK]` extractor, 15 tests).
  - New: `apps/shell/src/conversation/dialogueLayer.test.ts`
    (15 tests covering every shape the streaming parser
    must handle, including the "Claude Code ignores the
    directive" fallback).
  - New: `apps/brain/tests/test_dialogue_layer_directive.py`
    (2 tests pinning the orchestrator's system-prompt
    contract — the `[SPEAK]` directive is present AND the
    prompt positions Claude Code as the brain).
  - Renamed: `ILLM` → `IClaudeCode`, `ILLMTurnHandle` →
    `IClaudeCodeTurnHandle`, `LlmToken` → `ClaudeCodeToken`.
    Added `SpokenToken` for the dialogue-layer output stream.
  - Test totals: 184 shell tests passing (was 165 before
    5.3), 69 brain tests passing (was 67 before 5.3).
- **5.4 Claude Code runtime integration (persistent session)** ✅
  - The brain owns a single, persistent Claude Code session
    that lives for the entire application lifetime. Lifecycle:
    `start()` once at app launch → many `run_turn()` calls →
    `stop()` once at shutdown. The session_id is captured at
    `start()` and reused for every turn.
  - The dialogue layer now runs **server-side** in the brain's
    `BrainOrchestrator`. The shell receives the already-rewritten
    spoken text on `assistant://claude_code_event` and never
    sees Claude Code's raw engineering prose.
  - A new shell-side `BrainClaudeCode` adapter implements
    `IClaudeCode` by talking to the brain over IPC. The
    `ConversationManager` opens turns the same way it opens
    any other backend; the adapter is a thin routing layer.
  - The Tauri shell's Rust process forwards the brain's
    `Hello{world: "type|key=value|..."}` carriers on a new
    `assistant://claude_code_event` Tauri channel. The
    shell-side adapter re-parses the world field into typed
    `ClaudeCodeEvent`s.
  - The shell's `BrainClaudeCode` also publishes user turns
    on `assistant://user_turn`. The Rust Tauri-shell process
    relays the turn to the brain's IPC server as a
    `UserTurnMsg`; the server dispatches it to the registered
    `BrainOrchestrator.run_turn()`. The reply is a `Pong`;
    the actual response events flow back on the publisher
    bus.
  - The orchestrator publishes a `BrainStatus{state: ready}`
    event on `start()` so the renderer's TauriVoiceAdapter
    can transition the FSM out of `Disconnected`.
  - `interrupt()` propagates to the backend without killing
    the session — barge-in is a `claude_code_interrupt`
    that preserves the persistent session.
  - See `docs/CLAUDE_CODE_RUNTIME.md` for the full
    architecture (research findings, IPC protocol, lifecycle,
    failure recovery).
  - New: `apps/shell/src/conversation/BrainClaudeCode.ts` +
    `.test.ts` (18 tests covering IPC routing + world parser).
  - New: `apps/brain/src/assistant/dialogue.py` (the Python
    port of the streaming `[SPEAK]` extractor, 19 tests).
  - New: `apps/brain/tests/test_user_turn_dispatch.py` (7
    tests for the IPC dispatch path).
  - New: `apps/brain/tests/test_persistent_session.py` (10
    tests pinning the persistent-session contract).
  - Updated: `apps/shell/src-tauri/src/ipc.rs` (forward
    `Hello` carriers on `assistant://claude_code_event`).
  - Updated: `apps/brain/src/assistant/brain/types.py`
    (`UserTurnMsg` + `BrainStatus` on the wire envelope).
  - Updated: `apps/brain/src/assistant/ipc/server.py`
    (`set_brain_orchestrator()` + `_dispatch_user_turn`).
  - Test totals: 205 shell + 105 brain tests passing.
- **5.5 Provider-independent Brain Runtime + real-time pipeline** ✅
  - **Framework selection** (open-source-first evaluation): PydanticAI
    (MIT) chosen over OpenHands, LangGraph, Mastra, BeeAI, Atomic
    Agents, OpenManus. Full comparison + rationale in `docs/DECISIONS.md`
    (ADR-026) and `docs/BRAIN_RUNTIME.md`.
  - **New `PydanticAgentBackend`** implements the existing `AgentBackend`
    Protocol using PydanticAI. Provider-independent: the only
    provider-specific code is a thin OpenAI-compatible client pointed at
    MiniMax-M2.7-highspeed (`settings.llm`). `get_backend()` returns it; the
    retired `ClaudeCodeBackend` stays for reference. Persistent
    in-process message history replaces the per-session subprocess.
  - **Streaming reasoning** — token-delta streams run through the
    dialogue layer; `<think>` blocks are disabled at the provider (lower
    latency) and stripped by a streaming safety net.
  - **Streaming TTS** — `StreamingTtsRunner` synthesises each complete
    sentence the moment it closes and publishes `TtsAudio` immediately:
    the avatar begins speaking before generation completes (measured
    2 s warm to first audio). One `TtsStart`/`TtsEnd` per turn keeps the
    shell's session invariant.
  - **Phoneme-driven lip sync** — Kokoro phonemes → ARKit viseme indices
    per ~20 ms frame, carried on `TtsAudio.visemes`; the renderer's
    `WebAudioPlayer` schedules them in sync with playback and
    `AvatarController` applies the correct mouth shape per viseme (no
    more amplitude faking).
  - **Barge-in** — shell `ConversationManager.interrupt()` stops local
    audio instantly and sends `InterruptMsg` via a new `brain_cancel_turn`
    Tauri command; the brain cancels the reasoning stream AND the
    streaming TTS worker (verified live: 0 audio after interrupt,
    `TtsEnd(cancelled=True)`).
  - **Shell→brain turn path fixed** — user turns now route through the
    `brain_send_turn` Tauri command (the legacy `assistant://user_turn`
    event path never reached the brain).
  - **MCP resilient** — servers that can't start are pruned at boot
    instead of aborting every turn; the permission gate runs in
    `process_tool_call` before a tool executes.
  - **Kokoro path fix** — the service now resolves the model from the
    macOS Application Support location where the installer downloads it
    (previously silently fell back to the stub).
  - **Tests** — +25 brain tests (Pydantic backend, streaming TTS,
    interrupt dispatch, think stripper) and +8 shell tests (viseme
    sync, transports). Totals: 130 brain + 213 shell, all green.
  - **Docs** — `BRAIN_RUNTIME.md` (new), ADR-026/027, ARCHITECTURE,
    CONVERSATION, PERFORMANCE, README.
- **5.6 Barge-in + interruption** any active speech is cancellable
  from any input source (wake word reset, VAD start, manual key).
  All queued audio is dropped, talking animations blend back to
  listening, the Claude Code stream is cancelled. (Basic barge-in
  via `onVadSpeech` during `Speaking` is already in 5.2.)
- **5.7 End-to-end verification** build, launch, walk every state
  manually: wake → listen → think → speak → interrupt → idle. The
  rendered application — not logs — is the source of truth.

**Phase 6 — Conversational Companion polish.** ✅ (in progress)
Goal: make the assistant *feel* like a real conversational companion —
no repeated wake phrases, persistent memory, a visibly-talking avatar,
and a research-backed voice decision.

- **6.1 Continuous conversation mode** `ConversationSessionManager`
  (shell) + brain-side session timer. Wake phrase required only to
  *begin* a conversation; within an active session the user speaks
  naturally (VAD speech auto-wakes Idle→Listening). Every interaction
  resets the inactivity timer (default 8 min, configurable via
  `sessionTimeoutMs`); on expiry the assistant returns to Idle and the
  wake phrase is required again. See `docs/CONVERSATION_SESSION.md`.
  - New: `apps/shell/src/conversation/sessionManager.ts` (+ 8 tests),
    `session_expired` event, `sessionTimeoutMs` config + manifest.
  - New: brain `SessionConfig.timeout_s` + `WorkingMemoryStore`
    parallel timer.
- **6.2 Memory system** `MemoryManager` facade over three layers:
  Profile (durable user facts via `KnowledgeStore`), Episodic
  (recent turns + semantically-relevant chunks, never the whole
  history), Working (session-scoped, cleared on session expiry).
  Provider-independent; `build_turn_context()` assembles the prompt
  block. See `docs/MEMORY_ARCHITECTURE.md`.
  - New: `apps/brain/src/assistant/memory/manager.py` (facade),
    `working.py` (`WorkingMemoryStore`), `InMemoryEpisodicStore`,
    `InMemorySemanticStore`; config `MemoryConfig.session_timeout_s`.
  - Wiring: orchestrator `_compose_turn_context`/`_persist` delegate to
    the facade; `__main__.py` wires a working store.
  - Tests: 10 in `tests/test_memory_manager.py`.
- **6.3 Speaking animation** hold the conversational animation while
  speaking/listening/thinking. `IdleStateMachine.holdState()` /
  `releaseHold()` stop idle clips from expiring mid-sentence; the
  talking state is the PRIMARY motion (idle is only subtle secondary
  motion). Per-turn talking-state rotation. See `docs/CONVERSATION.md`.
  - New: `IdleStateMachine.holdState/releaseHold/isHeld` (+ 6 tests),
    `AnimationController.setState` hold wiring.
- **6.4 Voice research + quality** evaluated Kokoro-82M, Piper
  (archived), Coqui XTTS-v2 (company shut down), MeloTTS, StyleTTS2,
  F5-TTS, Bark/ChatTTS. Retained **Kokoro-82M** — the only candidate
  meeting every hard constraint (Apache/MIT, maintained, streaming,
  <150 ms latency, phoneme visemes). Full comparison +
  `docs/VOICE_SYSTEM.md`. Loudness: LUFS normalize (-14) + true-peak
  limiter (see `docs/BRAIN_RUNTIME.md`).
- **6.5 Tests** — 8 session-manager + 6 idle-hold + 10 memory + 3
  conversation session tests added. Totals: 151 brain + 233 shell.

**Phase 7 — Conversation polish (persona, memory, interruptions).** ✅
Goal: the assistant stops feeling like a generic language model and feels
like Luna — a long-term desktop companion that remembers naturally, speaks
naturally, and maintains a warm, consistent personality.

- **7.1 Provider migration** — reasoning moves to MiniMax-M2.7-highspeed
  (~100 tps, 204,800 ctx). M2.x cannot disable thinking, so the streaming
  `<think>` stripper is now the primary defence (ADR-032).
- **7.2 Layered persona** — `assistant.persona.Persona` renders a layered
  system prompt (Identity → Personality → Behaviour → Speech Style →
  Memory) from `[assistant]`/`[personality]`/`[speech]` config blocks.
  Future companions are a config change (ADR-033).
- **7.3 Memory extraction** — the persona teaches the model to emit
  internal `[MEMORY]` notes; a tolerant parser + `MemoryManager`
  allowlist persist durable facts (names/preferences/projects) and drop
  noise. `[MEMORY]` is stripped by the dialogue layer so it is never
  spoken. (ADR-034)
- **7.4 Memory retrieval** — semantic relevance floor (cosine),
  dedupe vs recent turns, capped context, and per-turn semantic indexing
  on write so cross-session recall works.
- **7.5 Interruption + flow** — barge-in during Thinking (FSM
  `Thinking→Interrupted`), stale pending-TTS sentences dropped on cancel,
  spoken text resets per Listening, natural-variation prompt guidance.
- **7.6 Tests** — +26 brain (178) and +5 shell (244); tsc/vite/cargo clean.

## Post Phase 5

- **Phase 6 — Environmental awareness.** Screen capture, OCR, UI
  understanding, window detection, application awareness. The
  companion begins understanding what the user is currently doing
  without becoming autonomous.
- **Phase 7 — Polished UI + .dmg.** Settings UI, MemoryViewer,
  MCPManager, AvatarManager, SystemStatus, FirstRun wizard, permission
  grant flow, packaged notarized .dmg.
- **Phase 8 — v1.0.0 release.** Docs in lockstep; CI green; smoke
  test passes; tag v1.0.0.

## Post v1.0 (no commitment yet)

- Optional Moshi-style full-duplex audio-native model.
- WebGPU fallback in the renderer.
- Optional cloud TTS providers fleshed out.
- Cross-platform support (Tauri makes it cheap — we just don't validate
  it yet).
- Skill authoring visual tooling.
- Plugin-level permission scopes.
- Battery-aware throttling for laptops.
