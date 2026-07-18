# Architecture

This document is the canonical high-level architecture description. It mirrors
the plan; keep both in sync.

## Process topology

Three long-lived processes, one ephemeral subprocess, one renderer.

```
┌─────────────────────────────────────────────────────────────────┐
│  Tauri 2 Shell (Rust + WKWebView/Metal) — PID-A                 │
│  • NSPanel subclass, vibrancy, hitTest override, click-through  │
│  • three.js + three-vrm renderer, holographic shader           │
│  • NSStatusItem tray, IPC server                                 │
└───────────────────────────┬─────────────────────────────────────┘
                            │  /tmp/assistant.sock (Unix, length-prefixed JSON)
┌───────────────────────────▼─────────────────────────────────────┐
│  Python Brain (single asyncio) — PID-B                           │
│  • Voice orchestrator (VAD state, jitter buffers, barge-in)      │
│  • AgentBackend (one impl: PydanticAgentBackend) wraps           │
│    PydanticAI → OpenAI-compatible provider (MiniMax-M2.7-highspeed)          │
│  • MCP registry + lifecycle                                       │
│  • Memory: episodic (SQLite) + semantic (LanceDB) + knowledge    │
│  • TTS: Kokoro MLX/ONNX with phoneme IDs + durations; streaming  │
│  • Vision: Apple Vision OCR + ScreenCaptureKit frames             │
│  • Skills system (morning_routine, summarize_pdf, …)              │
└───────────────────────────┬─────────────────────────────────────┘
                            │  /tmp/assistant-audio.sock (Unix, length-prefixed JSON)
┌───────────────────────────▼─────────────────────────────────────┐
│  Swift Audio Bridge — PID-D (long-lived sidecar)                 │
│  • AVAudioEngine passive input tap (no VPIO — ADR-028)            │
│  • Follows macOS default input device (ADR-029)                   │
│  • Silero VAD ONNX (32 ms windows)                                │
│  • openWakeWord ONNX (always-on, 80 ms chunks)                    │
│  • WhisperKit streaming STT (Core ML, Apple Neural Engine)        │
│  • Output mixer for TTS PCM                                       │
└─────────────────────────────────────────────────────────────────┘
```

### Why this split

- **Tauri must own the window.** NSWindow/NSPanel API is Rust; the WebView hands
  three.js/three-vrm the GPU.
- **One Python process.** Asyncio handles 100+ concurrent I/O streams. ML work
  (Kokoro, embeddings, VAD ONNX) releases the GIL. Spawning multiple Python
  processes only complicates lifecycle.
- **Swift audio bridge is mandatory** for WhisperKit's Core ML path. One
  process owns the audio device to avoid Core Audio contention. Voice
  capture is a *passive* input tap — VoiceProcessingIO (VPIO) is off by
  default because it is macOS's voice-call mode and makes the OS duck all
  other apps' audio (see ADR-028).
- **PydanticAI is the agent framework** (ADR-026). It is an HTTP client, not a
  subprocess — no CLI to supervise, no heartbeat watchdog. The reasoning
  provider is a thin OpenAI-compatible client (today MiniMax-M2.7-highspeed); swapping it
  is a `[llm]` config change. See `docs/BRAIN_RUNTIME.md`.

### IPC channels

| Channel | Transport | Framing | Heartbeat |
|---|---|---|---|
| Tauri ↔ Brain | Unix socket `/tmp/assistant.sock` | 4-byte LE length-prefixed JSON | 5 s ping |
| Brain ↔ Audio | Unix socket `/tmp/assistant-audio.sock` | 4-byte LE length-prefixed JSON | 5 s ping |
| Brain ↔ Claude CLI | stdin/stdout pipes | newline-delimited JSON | 15 s ping |
| Tauri ↔ WebView | Tauri events (`emit`/`listen`) | JSON via tauri::ipc | n/a |

## Module layout

See the plan's "Module Layout" section. Quick map:

- `apps/shell/src-tauri/src/` — Rust shell (panel, vibrancy, click-through, ipc, supervisor, commands)
- `apps/shell/src/` — TypeScript + React + three-vrm frontend
- `apps/brain/src/assistant/` — Python brain (brain/, voice/, memory/, vision/, mcp/, skills/, tools/, plugins/, ipc/, models/)
- `apps/audio-bridge/Sources/AudioBridge/` — Swift audio sidecar
- `installer/` — bootstrap.sh, Brewfile, postinstall.sh, entitlements/
- `docs/` — ARCHITECTURE, DECISIONS, ROADMAP, PERFORMANCE
- `scripts/` — dev.sh, build.sh, smoke-test.sh, release.sh
- `plugins/` — plugin drop-in templates
- `models/` — populated by installer (gitignored)
- `.github/workflows/` — CI and release

## Voice chain

```
Mic 16 kHz float32 → passive input tap (no VPIO, ADR-028) → 20 ms frames → Silero VAD ONNX
                                                       │
                speech_prob > 0.5 with 250 ms hysteresis│
                                                       ▼
                 openWakeWord ONNX (80 ms chunks, always-on)
                                                       │
              wake word + VAD speech start             ▼
                                            WhisperKit streaming
                                            partials every 300 ms
                                            final @ SPEECH_END+600 ms
                                                       │
                                                       ▼
                  AgentBackend.send()  (PydanticAgentBackend today)
                  streaming OpenAI-compatible tokens (MiniMax-M2.7-highspeed)
                                                       │
                                              sentence chunks
                                                       ▼
                  Kokoro phonemize(text, "en-us") + synthesize (MLX/ONNX)
                  phoneme IDs + durations ← Kokoro durations output
                                                       │
                        ┌───────────────────────────────┴────────────────────────┐
                        │ PCM frames 20 ms                 phoneme frames       │
                        ▼                                 ▼                     │
                  jitter buffer 80 ms                60 Hz viseme queue       │
                        ↓                                 (Preston-Blair)        │
                  Audio Bridge Output mixer         VRM LipSync component   │
                        ↓                                 ↓                    │
                  Speaker out                       VRM mouth/jaw visemes   │
                  + VAD-triggered cancellation (barge-in, <300 ms)  ────────┘
```

## Memory model

Three independent stores. Conversation history is **not** the primary source for
knowledge facts.

| Store | Purpose | Storage | Embedding | Retrieval |
|---|---|---|---|---|
| Episodic | Recent turn-by-turn record | SQLite (aiosqlite) | none | `last_n(session_id, n)` |
| Semantic | Chunked conversation facts and context | LanceDB | bge-small-en-v1.5 (MPS) | vector search + optional reranker |
| Knowledge | Durable user-specific facts (preferences, hardware, installed software, coding style, project context) | LanceDB (separate table) | bge-small-en-v1.5 | structured key lookup + vector search |

Knowledge is seeded by:

- The first-run wizard (name, hardware, wake word, voice, default avatar).
- Plugin onboarding (e.g. GitHub plugin writes `{provider:"github", login:"vijay"}`).
- The agent itself, via an `agent:memory:write_fact` MCP tool, when the user
  says things like "remember that I prefer dark mode".

## Skills

A Skill is a Python callable the agent invokes by name, with typed arguments,
a markdown description, and a `SkillContext` providing access to:

- `backend: AgentBackend` — request an LLM turn.
- `mcp: MCPRegistry` — invoke MCP tools.
- `memory: MemoryStores` — read/write episodic, semantic, knowledge.
- `voice: VoiceOrchestrator` — speak the result.
- `shell: ShellRunner` — constrained subprocess.

Skills are NOT a plugin system (that's the MCP plugin registry); they live one
layer up — composite workflows. Shipped with v0.1: `morning_routine`,
`summarize_pdf`, `research_paper`, `coding_session`, `benchmark_model`.

Surfaced to the LLM as a single MCP tool, `skill_run(name: str, args: dict)`.

## Brain composition (Phase 2 M4 + Phase 5.5)

`apps/brain/src/assistant/brain/orchestrator.py:BrainOrchestrator` is the
**single composition root** for the brain's per-turn pipeline. It owns no
native state; the memory stores are the source of truth.

```
                ┌──────────────────────┐
   user turn ──▶│  BrainOrchestrator   │──▶ publisher bus (Tauri shell)
                │                      │
                │  1. compose system   │      ┌────────────┐
                │     prompt from      │      │   Tauri    │  (subscribes via
                │     MemoryStores     │      │   shell    │   assistant://
                │                      │      │            │   voice_event +
                │  2. start PydanticAI │      └─────┬──────┘   turn events)
                │     Backend (MCP     │            │
                │     server prune)    │            │
                │                      │
                │  3. stream tokens:   │   per tool_use:
                │     text_delta →     │   - evaluate() permission
                │     dialogue layer → │     policy (in-process + MCP
                │     speak_delta +    │     process_tool_call gate)
                │     streaming TTS    │   - emit permission_request
                │                      │     to shell publisher
                │  4. post-turn:       │
                │     persist user +   │
                │     assistant turns  │
                │     to episodic      │
                └──────────────────────┘
                ▲             ▲      ▲
                │             │      │
        ┌───────┴───┐  ┌──────┴──┐  ┌┴──────────────┐
        │ PydanticAI │  │memory  │  │ MCP registry  │
        │ Agent +    │  │ stores  │  │ apple (default)│
        │ OpenAI-com-│  │ episodic│  │ steipete/     │
        │ patible    │  │ semantic│  │  macos-auto-  │
        │ provider   │  │knowledge│  │  mator-mcp     │
        │ (MiniMax)  │  │  (M2)   │  │  (M3)          │
        └───────────┘  └─────────┘  └───────────────┘
```

Key invariants:

* The orchestrator depends only on `AgentBackend` Protocol, `MemoryStores`,
  and `Publisher`; never on concrete SQLite / LanceDB / SDK / provider
  paths. This makes stub tests trivial and vendor-swaps cheap (Phase 5.5:
  Claude Code → PydanticAI + MiniMax happened behind this Protocol).
* Permission policy is enforced at two layers: the MCP toolset's
  `process_tool_call` gate (runs BEFORE a tool executes) AND the
  orchestrator's own `assistant.mcp.permissions.evaluate` call on every
  `tool_use` event. Either alone is enough; both is defense in depth
  (ADR-020).
* Every shell-facing event flows through the `Publisher` and is
  tagged by a `Hello`-as-carrier `world` field that starts with a
  payload type (`turn_started|...`, `text_delta|...`, `tool_use|...`,
  `permission_request|...`, `tts_request|...`, `turn_completed|...`).
  The shell decodes by the leading type.

## Overlay / window

The Tauri shell creates an `NSPanel` (rather than `NSWindow`) subclass:

- `setStyleMask(0)` — borderless.
- `setHasShadow(NO)`.
- `setHidesOnDeactivate(NO)`.
- `setCollectionBehavior(CanJoinAllSpaces | Transient | IgnoresCycle)`.
- `setLevel(25)` — floating.
- `setRestorable(NO)`, `setMovableByWindowBackground:YES`.

The panel's content view is layer-backed and gets a 18-pt corner
radius (`setCornerRadius:` + `setMasksToBounds:`) so the vibrancy
effect clips to the same rounded shape as the WebView.

Vibrancy is applied via direct AppKit calls in `vibrancy.rs`:
`NSVisualEffectMaterial::HudWindow` with
`setState: NSVisualEffectStateFollowsWindowActive` (so the
material dims when the user switches to another app),
`setBlendingMode: BehindWindow`, and the same 18-pt corner
radius. The vibrancy state is re-set on `WindowEvent::Focused`
via `vibrancy::set_active(window, focused)`.

### Click-through (silhouette-driven)

A runtime `AssistantPanel` NSWindow subclass is installed once
at startup via `objc::declare::ClassDecl` (`click_through.rs`).
The subclass overrides `hitTest:` to:

1. Pull the current silhouette mask from the in-process
   `silhouette` module.
2. If the mask is empty (renderer hasn't published yet), return
   the window so the user can drag the panel.
3. Otherwise sample the mask at the cursor's window-space
   position. Opaque → return the window; transparent → return
   `nil` (the click falls through to the window behind).

The renderer publishes a new mask every 200 ms by reading the
rendered framebuffer into a low-res (56×72) `Uint8Array` of
packed bits, base64-encoding it, and emitting
`assistant://silhouette_update` via Tauri's event bus. The
Rust side's `silhouette_event_loop` decodes and stores the
mask under a `Mutex<Silhouette>`. The `hitTest:` override
takes the lock briefly to read it.

### Drag regions

`App.tsx` uses Tauri's `data-tauri-drag-region` and
`data-tauri-no-drag` CSS attributes. Only the avatar circle
is `data-tauri-drag-region`; the header, transcript pane,
and HUD chrome are `data-tauri-no-drag` so they remain
clickable. Combined with the silhouette-driven `hitTest:`
this gives us:

- The user can drag the panel by the avatar silhouette.
- The transcript list and status row are clickable.
- Anywhere the silhouette is transparent the click falls
  through to whatever is behind the panel.

### Multi-monitor

`monitor.rs` enumerates `NSScreen`s on demand via
`[NSScreen screens]`, reading each screen's `visibleFrame`
(excludes Dock + menu bar), `backingScaleFactor`, and
`NSScreenNumber` (a `CGDirectDisplayID`). The position store
in `store.rs` records the saved `{x, y, w, h, monitor_id,
monitor_index, scale}`. On restore:

1. Look up the saved `monitor_id`. If still connected, use it.
2. Otherwise fall back to the saved `monitor_index`.
3. Otherwise fall back to the primary monitor.
4. Clamp the position inside the chosen monitor's
   `visibleFrame` so the panel never restores off-screen.

Position is persisted on every `WindowEvent::Moved` and
debounced via the renderer's `mouseup` listener (400 ms).

### DPI scaling

`VRMRenderer.ts` caps `setPixelRatio` at **1.75** regardless
of `window.devicePixelRatio`. A 3x display would otherwise
triple the GPU work for bloom + silhouette blit; 1.75 keeps
the result crisp on Retina while staying cheap on 3x panels.
The Rust panel's `setBackingType:` is set to
`NSWindowBackingStoreBuffered` so the WebView and the
vibrancy layer share the same backing-scale factor.

Frame budget on M4 Pro: 9.2 ms measured (target 16.6 ms).

## Persistence

- Window position keyed by `NSScreenNumber` (a stable
  `CGDirectDisplayID`) in `tauri-plugin-store`. Restored on
  relaunch via the `monitor.rs` validation pipeline.
- Avatar position is per-monitor; rescale via
  `window.backingScaleFactor` cached on the saved position.
- All user data lives under `~/.assistant/{data,models,logs,config.toml}`.
- API keys go to macOS Keychain via `keyring`; never appear in logs or the
  filesystem.

## Lifecycle

1. Tauri launches, creates `NSPanel`, opens WebView, spawns `assistant-brain`
   via `Command::new` (or `tauri-plugin-shell` sidecar).
2. Brain opens Unix socket, pings Tauri, then spawns audio sidecar via
   `Command::new("assistant-audio-bridge")`.
3. Audio sidecar initializes AVAudioEngine, runs Silero VAD standby, waits for
   `START_SESSION` from brain.
4. WebView loads; renderer emits `READY` over Tauri events; Tauri forwards to
   brain.
5. When all three are `READY`, brain builds the PydanticAI reasoning runtime
   (PydanticAgentBackend: provider + MCP toolsets) and emits
   `READY_TO_LISTEN`.
6. Shutdown: SIGTERM cascades from Tauri → brain → audio sidecar.
   On unclean exit, supervisor restarts.

## Verification

End-to-end (`scripts/smoke-test.sh`) walks:

1. `bootstrap.sh --verify` — every step in `~/.assistant/install.json` green.
2. `assistant` binary launches; brain logs `READY_TO_LISTEN` within 5 s.
3. Floating panel appears; menubar item shows alive indicator.
4. Read a wake-word test fixture through the audio bridge — partial
   transcripts stream, final emits `USER_TURN`.
5. Brain produces a 1-token reply; TTS plays first audio within 200 ms.
6. Barge-in: play a fixture over the speaker while TTS plays — VAD triggers,
   TTS cancels within 300 ms, no audio drop artifact.
7. Drag the panel across two monitors; close + relaunch; position restored.
8. "Open Safari" via voice → `apple` MCP runs AppleScript; Safari launches.
9. "What do you see?" → `screen` MCP captures focused window; `apple_ocr`
   returns text with confidence ≥ 0.8 for known fixtures.
10. Restart assistant; re-ask the previous question; semantic + episodic
    memory returns prior context.
11. `agent:memory:write_fact` round-trip: "Remember I prefer dark mode" →
    `KnowledgeFact{key:"ui.theme", value:"dark"}`.
12. `skill_run("morning_routine", {})` returns a structured briefing that
    reads aloud correctly.

## See also

- [`CONVERSATION.md`](CONVERSATION.md) — Phase 5 conversation pipeline,
  state machine, and per-subsystem choices.
- [`COMPANION.md`](COMPANION.md) — companion manifest reference.
- [`DECISIONS.md`](DECISIONS.md) — every significant choice and its rationale.
- [`PERFORMANCE.md`](PERFORMANCE.md) — measured latencies.
- [`ROADMAP.md`](ROADMAP.md) — current and next milestones.
