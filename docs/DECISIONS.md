# Decisions (ADRs)

Each entry follows:

```
## ADR-NNN: Title
Status: Accepted (or Superseded by ADR-XYZ)
Date: YYYY-MM-DD

### Context
What was the situation, what trade-offs were on the table.

### Decision
What we chose.

### Consequences
What becomes easier; what becomes harder; what risks we accept.
```

---

## ADR-001: Tauri 2 over Electron
Status: Accepted
Date: 2026-07-30

### Context
Need a desktop shell on macOS Apple Silicon. Options: Electron, Tauri 2, native
Swift, Flutter, Wails.

### Decision
Tauri 2.

### Consequences
Easier: smaller binary (~5 MB vs 80 MB), native NSPanel via private API, ~10×
lower RAM, Metal via WKWebView, no Chromium to maintain.
Harder: Python distribution is trickier than Electron (we use a sidecar pattern),
plugin ecosystem smaller, WebKit quirks. Mitigated by spinning a small Swift
sidecar for Apple-only audio APIs.

---

## ADR-002: VRM 1.0 over Live2D
Status: Accepted
Date: 2026-07-30

### Context
Need a 3D avatar with lip-sync on macOS. VRM (MIT-spec) vs Live2D (commercial
license required for closed-source).

### Decision
VRM 1.0, via three.js + @pixiv/three-vrm v3.

### Consequences
Easier: MIT-licensed renderers (three-vrm), huge permissive avatar library on
VRoid Hub, first-class Apple-Silicon GPU acceleration via WebGL/Metal.
Harder: less "anime painterly" out of the box than Live2D; mitigated by MToon
material + holographic shaders that recover the aesthetic.

---

## ADR-003: WhisperKit over whisper.cpp
Status: Accepted
Date: 2026-07-30

### Context
Need a streaming, low-latency, Apple-Silicon-native STT. Options: whisper.cpp,
mlx-whisper, faster-whisper, WhisperKit, Distil-Whisper.

### Decision
WhisperKit (Argmax, MIT) as primary; SimulStreaming + faster-whisper/MLX as
fallback if p95 latency >500 ms.

### Consequences
Easier: native Core ML on ANE; Argmax's benchmarks show 2× whisper.cpp on M4
Pro; batched streaming parameter (`enableBatchedStreaming`) for real partial
transcripts.
Harder: Swift-side dependency forces the audio bridge to be Swift (we plan
that anyway). Knowledge cutoff can lag whisper.cpp; mitigated by keeping
SimulStreaming as a fallback.

---

## ADR-004: Kokoro over Orpheus, Piper, F5-TTS
Status: Accepted
Date: 2026-07-30

### Context
Need a fully-local, commercial-usable TTS. Options: Piper (now GPL-3.0 via
fork — unsuitable), Coqui XTTS v2 (unmaintained), Orpheus (Llama-3B +
heavier), Kokoro (82M Apache-2.0), F5-TTS (CC-BY-NC model), ChatTTS
(AGPL/NC).

### Decision
Kokoro 82M (Apache-2.0) as default. Orpheus retained as opt-in expressive
alternative.

### Consequences
Easier: best quality-per-parameter in 2026; MLX/ONNX support; many voices;
commercial-safe license; <200 ms first-audio.
Harder: phoneme ID extraction is via `kokoro_onnx.tokenizer.phonemize()` —
slightly awkward; we wrap it in a clean interface. Some voices remain
under-baked; mitigated by shipping a curated default voice (`af_heart`).

---

## ADR-005: claude-agent-sdk over direct anthropic-sdk-python
Status: Superseded by ADR-026
Date: 2026-07-30

### Context
Reasoning loop needs tool use, hooks, MCP, sub-agents. Options:
`anthropic-sdk-python` (raw) vs `claude-agent-sdk` (which bundles Claude
Code CLI and the protocol).

### Decision
claude-agent-sdk. BUT the brain never imports it directly; it goes through
the `AgentBackend` Protocol with one impl (`ClaudeCodeBackend`).

### Consequences
Easier: get hooks, MCP server registry, sub-agents, slash commands, `CLAUDE.md`
context, and session persistence "for free" from a battle-tested agent loop.
Harder: pinned to Claude Code CLI version; known stream-stall bug on long
context (heartbeat + restart mitigates).
Future-proof: swapping the LLM does not require touching any module outside
`ClaudeCodeBackend` plus `backend.py`'s `get_backend()` factory.

> **Superseded (Phase 5.5):** Claude Code is no longer the implementation
> target. The provider-independent Brain Runtime uses PydanticAI (ADR-026).
> The `ClaudeCodeBackend` remains in the tree for reference only.

---

## ADR-006: AgentBackend interface, one impl only
Status: Superseded by ADR-026
Date: 2026-07-30

### Context
Want the architecture to be future-proof without speculative complexity. The
user explicitly asked for a lightweight Protocol with one implementation,
no placeholder code, no registry of unimplemented backends.

### Decision
`AgentBackend` Protocol in `apps/brain/src/assistant/brain/backend.py` with
exactly one v0.1 implementation: `ClaudeCodeBackend`. `get_backend()`
unconditionally returns `ClaudeCodeBackend(...)`. No abstract base class,
no NotImplementedError, no empty `class CodexBackend: pass`.

### Consequences
Easier: net diff is one ~30-line Protocol + a renamed wrapper file. No
speculative code paths. Adding a future backend means writing a new module +
a single conditional in `get_backend()`; nothing else changes.
Harder: committing to "today the answer is always Claude Code." Acceptable
because the user explicitly chose MiniMax-M3 as the LLM.

> **Superseded (Phase 5.5):** the single-impl contract survives but the
> impl is now `PydanticAgentBackend` (ADR-026). `get_backend()` returns it.

---

## ADR-007: LanceDB over Chroma, Qdrant, sqlite-vec
Status: Accepted
Date: 2026-07-30

### Context
Embedded vector DB for semantic + knowledge memory. Options: LanceDB
(columnar, Rust+PyO3, ML-native), Chroma (Python-friendly, slower at scale),
Qdrant (Rust, heavier), sqlite-vec (smallest footprint, smallest feature
set).

### Decision
LanceDB embedded.

### Consequences
Easier: columnar Lance format is ideal for ML pipelines; PyO3 bindings;
single-process; integrates cleanly with bge-small embeddings on MPS.
Harder: younger than Chroma; some advanced metadata filtering less mature.
Mitigated by knowledge store being a separate, simpler table.

---

## ADR-008: Three memory stores (episodic, semantic, knowledge)
Status: Accepted
Date: 2026-07-30

### Context
Memory must support three different access patterns:
1. Recent verbatim turns (session-aware).
2. Chunked conversation facts cross-session.
3. Durable user-specific facts (preferences, hardware, installed software).

### Decision
Three stores. Conversation history is **not** the primary source for
knowledge facts — that store is seeded explicitly by the first-run wizard,
plugin onboarding, and the agent itself via an MCP tool.

### Consequences
Easier: each access pattern is tuned for its storage; knowledge has
confidence decay that's coherent with its purpose.
Harder: three places to look, three retrieval APIs. Mitigated by the
`MemoryStores` container exposing all three at once and a unified system-
prompt injection.

---

## ADR-009: Skills are composite workflows, not plugins
Status: Accepted
Date: 2026-07-30

### Context
We have both an MCP plugin registry (for new tools) and the desire for
reusable workflows ("Morning Routine", "Summarize PDF"). They're different
layers.

### Decision
A Skill is a typed, named, Markdown-described Python callable that
composes backend + MCP + memory + voice + shell. Discovered via PEP 660
entry-points plus `~/.assistant/skills/` drop-in. Surfaced to the LLM as
one MCP tool, `skill_run`.

### Consequences
Easier: agent can `skill_run("morning_routine", {})` from any turn; no new
LLM loop required; skills reuse the same `AgentBackend` session.
Harder: contributor onboarding must understand both plugins (MCP tools) and
skills (workflows). Mitigated by `docs/plugin-dev.md` and a `docs/skill-dev.md`.

---

## ADR-010: Apple Vision OCR (not Tesseract)
Status: Accepted
Date: 2026-07-30

### Context
Need OCR for "what's on the screen?" workflows.

### Decision
Apple Vision framework (`VNRecognizeTextRequest`) via `pyobjc-framework-Vision`.
Tesseract MCP kept as a fallback option for non-Latin scripts.

### Consequences
Easier: runs on the Apple Neural Engine; significantly faster and more
accurate than Tesseract for natural scene text; built-in language correction.
Harder: PyObjC binding layer is one extra abstraction.

---

## ADR-011: NSPanel + private API for the overlay
Status: Accepted
Date: 2026-07-30

### Context
A floating, transparent, always-on-top, click-through companion window.

### Decision
NSPanel subclass via `tauri-macos-private-api`. Pin the crate to 0.2.x;
wrap all calls in a `private_api` module so we can swap if breakage occurs.

### Consequences
Easier: macOS-native floating panel behavior without inventing our own;
vibrancy + click-through via real NSWindow APIs.
Harder: depends on a private-API crate that tracks Tauri releases. Mitigated
by pinning and isolating the surface area.

---

## ADR-012: State-driven installer
Status: Accepted
Date: 2026-07-30

### Context
Bootstrap must clone, install deps, download ~3 GB of models, configure
permissions, verify. It must be resumable.

### Decision
Single `bootstrap.sh` writes `~/.assistant/install.json` with one boolean
per step. Each step is gated on `is_done`; failures do not clobber the
state of completed steps. `bootstrap.sh --verify` is a no-op if every step
is green.

### Consequences
Easier: re-running the installer after a network drop resumes mid-flight;
CI can invoke with a clean `~/.assistant` and verify end-to-end.
Harder: state machine has to be careful not to mark "done" steps that
partially failed (mitigated by marking done only after explicit exit code 0).

---

## ADR-013: MiniMax-M3 over direct Anthropic API
Status: Superseded by ADR-026 (Phase 5.5 uses the OpenAI-compatible endpoint directly)
Date: 2026-07-30

### Context
User has `~/.claude/settings.json` configured with `ANTHROPIC_BASE_URL`
pointing at MiniMax (`https://api.minimax.io/anthropic`) and the API token
already set.

### Decision
Read `ANTHROPIC_BASE_URL` and `ANTHROPIC_AUTH_TOKEN` from
`~/.claude/settings.json` at boot. Do not hardcode.

### Consequences
Easier: integrates with user's existing Claude Code environment; user can
also point Claude Code elsewhere and our assistant follows.
Harder: depends on an external URL staying healthy; mitigations are out of
scope (LLM provider's responsibility).

> **Superseded (Phase 5.5):** the Brain Runtime talks to MiniMax's
> OpenAI-compatible endpoint (`https://api.minimax.io/v1`) directly via the
> `[llm]` block in `~/.assistant/config.toml` (or `ASSISTANT_LLM_API_KEY`),
> through PydanticAI's OpenAI provider. The legacy `~/.claude/settings.json`
> overlay remains as a fallback when the new `[llm]` block is absent.

---

## ADR-014: Apple Vision OCR (not Tesseract)
Status: Accepted
Date: 2026-07-30

### Context
Need OCR for "what's on the screen?" workflows.

### Decision
Apple Vision framework (`VNRecognizeTextRequest`) via `pyobjc-framework-Vision`.
Tesseract MCP kept as a fallback option for non-Latin scripts.

### Consequences
Easier: runs on the Apple Neural Engine; significantly faster and more
accurate than Tesseract for natural scene text; built-in language correction.
Harder: PyObjC binding layer is one extra abstraction.

---

## ADR-015: NSPanel + private API for the overlay
Status: Accepted
Date: 2026-07-30

### Context
A floating, transparent, always-on-top, click-through companion window.

### Decision
NSPanel subclass via `tauri-macos-private-api` crate (rejected — not on
crates.io) → applied via direct AppKit calls through `cocoa` + `objc`
crates. `NSPanel` is subclassed to disable shadows/border and float
at level 25 above all Spaces.

### Consequences
Easier: macOS-native floating panel behaviour without inventing our own;
vibrancy + click-through via real NSWindow APIs. Pin to Tauri 2's
`macos-private-api` feature flag (no separate community crate).
Harder: deprecated `cocoa` types give warnings; migrating to `objc2` is
deferred to Phase 4 polish.

---

## ADR-016: Phase 1 wake word is a WhisperKit-partial text matcher, not openWakeWord ONNX
Status: Accepted (with documented path to swap)
Date: 2026-07-30

### Context
The plan assigns wake word detection to the Swift audio bridge. The
canonical approach is `openWakeWord` (Apache-2.0 ONNX) running on CPU
via `onnxruntime-swift` or Core ML. Preparing Phase 1 surfaced two
constraints:

1. Apple's Swift ecosystem has no first-class openWakeWord integration;
   running ONNX requires `onnxruntime-swift-package-manager` (untested
   in the Argmax repository) **or** converting ONNX → Core ML with
   `coremltools`, which is an offline build step.
2. WhisperKit is already loaded by the bridge for STT; we can lean on
   its streaming partial transcripts to match a leading wake phrase
   without any additional model download.

### Decision
Phase 1 ships with `WakeWordMatcher` (Swift) running alongside WhisperKit.
The matcher consumes WhisperKit partial transcripts and returns the
matched wake phrase if the partial begins with it. No additional
models are downloaded at install.

### Consequences
Easier: zero new model downloads (saves ~5 MB and a Core ML conversion
step); wake-word latency piggy-backs on WhisperKit's existing
streaming; matches "hey assistant" reliably on the tiny.en model.

Harder: battery — running WhisperKit streaming continuously is more
expensive than a tiny `openWakeWord` CNN. For the v0.1 target device
(M-series Mac) this is acceptable.

Path forward: post-v0.1, ship a Core ML port of `openWakeWord` and
swap `WakeWordMatcher` for a `VNCoreMLRequest` streaming classifier.
The interface (`matchPartial(text) -> String?`) becomes
`match(audioBuffer) -> (phrase, confidence)?`. No other module needs
to change.

---

## ADR-017: Silero VAD via Core ML (replaces the energy + ZCR heuristic)
Status: Accepted
Date: 2026-07-30

### Context
Phase 1's first implementation used a hand-rolled RMS + zero-crossing-rate
voice-activity detector in Swift. That worked, but it was a heuristic — it
tuned to the developer's microphone and could be fooled by typing,
fans, or other noise. The plan called for Silero VAD (snakers4/silero-vad,
MIT), the de-facto open-source VAD benchmark, running directly on audio.

### Decision
We ship `SileroVAD.swift` (Swift bridge) backed by Apple's Core ML
framework running a community Core ML port of Silero VAD v6.2.1
(`aufklarer/Silero-VAD-v6.2.1-CoreML` on Hugging Face, MIT). The
bundled model is a `.mlmodelc` directory shipped as a Swift Package
resource (`Sources/AudioBridge/Resources/SileroVAD.mlmodelc/`,
~640 KB compressed).

IO and state:
- Input `audio`: Float16 `[1, 1, 576]` (16 kHz × 36 ms windows).
- Input `h`, `c`: Float16 `[1, 1, 128]` LSTM state.
- Output `probability`: Float16 `[1]`.
- Output `h_out`, `c_out`: Float16 `[1, 1, 128]` — threaded across calls.

The state machine in `VAD.swift` (`silence`/`speechStart`/`speech`/`speechEnd`)
is unchanged. The only behavioural change is that `probability` now comes
from a real ML model running on the Apple Neural Engine instead of a
signal-processing heuristic.

To run an inference the bridge buffers ≥ 576 samples from `AudioEngine`,
runs `MLModel.prediction(from:)` on a `DispatchQueue` (Core ML inference
is blocking but typically <3 ms for this model on ANE), consumes the
window, and emits a `VadState` IPC event when the state machine crosses
a threshold.

### Consequences
Easier: real model, robust to noisy environments, matches the plan;
Apple-Neural-Engine inference is essentially free at <3 ms/window,
well under budget; the conversion is shipped to the user (no install
step beyond the Swift Package).

Harder: more code than the heuristic (state-threaded Rust-LSTM-style
implementation in Swift). If the model is missing (developer ran
`swift build` before the resource was generated) the bridge degrades to
"silence-only" with a stderr warning — the rest of the audio pipeline
keeps functioning while VAD emits no events.

Trade-off note: `silero_vad_v4` (the original 512-sample window) was
considered, but the v6.2.1 Core ML port happens to use a 576-sample
window — we accept the 36-ms latency increase (still well within
budget; <40 ms total per VAD round-trip).

---

## ADR-018: openWakeWord runs in the Python brain, not the Swift bridge
Status: Accepted (deliberate architectural deviation)
Date: 2026-07-30

### Context
The plan assigns wake-word detection to the Swift audio bridge. The
canonical path is `openWakeWord` (Apache-2.0) running in Swift via a
Core ML port of the model + a Swift implementation of the
mel-spectrogram feature extractor. vDSP exists, but a production-quality
implementation of OpenWakeWord's preprocessor (64-mel-bin log-mel
spectrogram with specific windowing) in Swift is non-trivial.

### Decision
Wake-word detection runs in the **Python brain**, not the Swift
bridge. The Swift bridge remains responsible for microphone capture
(passive AVAudioEngine input tap — VPIO is opt-in only per ADR-028),
16 kHz resampling, framing, VAD, and STT — but it forwards each PCM
frame to the brain as a new `AudioFrame`
IPC message (160 bytes per ~20 ms frame ≈ 64 KB/s). The brain's
`WakeWordDetector` Protocol runs the openWakeWord model on those
frames and emits `WakeWord` events via the existing publisher.

### Boundary design — future Swift migration is a drop-in
The brain exposes `WakeWordDetector` as a Protocol with two
implementations today:
- `OpenWakeWordDetector` (production)
- `NullWakeWordDetector` (fallback when the model isn't installed)

A future Swift/Core ML implementation can slot in by:
1. Implementing the same `WakeWordDetector` Protocol.
2. Reading the same `AudioFrame` PCM stream the bridge publishes today.
3. Emitting the same `WakeWord` envelope via the publisher.
4. Leaving the IPC contract, publisher bus, and shell subscriber
   untouched.

When a production-grade Swift openWakeWord pipeline becomes available
(e.g. a stable Core ML port + Apple's Core ML MelSpectrogram API),
the brain can switch from `OpenWakeWordDetector` to a Swift-driver
detector by changing one factory line. **Nothing else in the system
needs to change.**

### Consequences
Easier: zero model downloads for Swift to add; the openWakeWord
Python package is on PyPI and ships wheels; production-quality
inference today.

Harder: ~64 KB/s of additional Unix-socket traffic (negligible on
local sockets); the "Swift owns wake word" framing from the original
plan is dropped (lost in a single boundary module); a Swift port of
openWakeWord would require either downloading ONNX runtime in Swift
or converting to Core ML *and* re-implementing the mel-spectrogram
preprocessor.

### OpenWakeWord audio budget
Inference on the `hey_jarvis` (~80 mB ONNX) tiny model is ≈ 1 ms on
a single Apple Silicon CPU core; we run on a window of 1.28 s of
audio (~80 ms of the wake-word activity, not 80 ms latency). Per-call
budget within the brain: <5 ms p50.

---

## ADR-019: Real `claude-agent-sdk` integration (no CLI scraping)
Status: Superseded by ADR-026
Date: 2026-07-31

### Context
Phase 0/1 stubbed `ClaudeCodeBackend` with `subprocess.Popen` of the
`claude` CLI and a hand-rolled JSON-line parser. Phase 2 needed a
production-quality, official-abstraction implementation.

### Decision
Phase 2's `ClaudeCodeBackend` uses Anthropic's `claude-agent-sdk`
(≥ 0.2.128) directly. The `AgentBackend` Protocol is unchanged; only
the implementation switched. The SDK's `ClaudeSDKClient` owns the
subprocess lifecycle, the JSON-event stream, hooks, MCP server boot,
and tool-use / permission events.

### Boundaries
* The SDK is the only implementation in v0.1. Adding a second vendor
  is a future change requiring (a) implementing `AgentBackend`, (b)
  updating `get_backend()`'s one factory line. No empty abstract
  base classes.
* Every privileged tool call flows through two layers of policy: the
  SDK's `PreToolUse` hook (in `assistant.brain.hooks`) AND the
  orchestrator's own `assistant.mcp.permissions.evaluate` call.
  Either layer alone is enough; both is defense in depth.
* MCP server registration flows through `McpRegistry.to_servers_dict()`
  and is the only place the SDK sees the MCP config — no string
  concatenation at the call site.

### Consequences
Easier: no CLI version drift to track, no JSON shape to reverse-engineer
when Anthropic ships a breaking change in `claude`; the SDK's
`include_partial_messages`, `permission_mode`, `set_permission_mode`,
`set_model`, `set_max_thinking_tokens`, etc. are immediately
available to the brain; production lifecycle (heartbeat + restart
watchdog) is a thin wrapper over the SDK's `interrupt()` and
`receive_messages()`.

Harder: the SDK's `claude-agent-sdk` Python package pulls a small
Node-bundled `claude` binary alongside the wheel; we have to
accept that binary alongside the user's own `claude` install (the
SDK respects `cli_path=` for redirection, but defaults to its bundled
binary). For our case this is fine because the user's `claude`
binary is what they already invoke from their shell.

---

## ADR-020: Permission policy is enforced twice (SDK hook + orchestrator)
Status: Accepted
Date: 2026-07-31

### Context
The user requirement is explicit: *"Every privileged tool invocation
should flow through the permission pipeline. Do not bypass
permissions."* The SDK's `PreToolUse` hook covers the standard
subprocess flow. But Phase 2 also needs to support stub backends
(used in tests) and any future "in-process" tool implementations
that bypass the SDK layer entirely.

### Decision
Permission policy runs in two places:

1. `assistant.brain.hooks._gate_tool_use` (the SDK `PreToolUse` hook).
2. `assistant.brain.orchestrator.run_turn` (the brain's per-turn
   pipeline).

Both call `assistant.mcp.permissions.evaluate(tool_name, tool_input)`
and respect the resulting `permission_decision` / `permission_request`
events. The orchestrator path covers stub backends and any tool that
bypasses the SDK layer.

### Consequences
Easier: the user's "no bypass" requirement is enforced at two layers;
a bug in one path is caught by the other.

Harder: each tool call is policy-checked twice. Cost is ~50 µs per
check (pure-Python rule table), so the duplicated work is
negligible.

---

## ADR-021: `MemoryStores` is the only handle the orchestrator uses
Status: Accepted
Date: 2026-07-31

### Context
The plan called for three memory stores (episodic SQLite, semantic
LanceDB, knowledge LanceDB). The risk is that "knowledge" leaks into
"semantic" or that the orchestrator special-cases one store. The
brain should only see one handle.

### Decision
The orchestrator depends on `MemoryStores` (a single handle) which
exposes `episodic`, `semantic`, `knowledge`. Each store implements
its own Protocol (`EpisodicStore`, `SemanticStore`,
`KnowledgeStore`). Tests use in-memory fakes (`InMemoryKnowledgeStore`)
that satisfy the same Protocol.

The orchestrator never imports `LanceDB`, `aiosqlite`, `sentence_transformers`,
or any concrete store — only the Protocols and the `MemoryStores`
container.

### Consequences
Easier: the orchestrator's tests don't need a real database; the
LanceDB / SQLite implementations can be swapped for a different
vector store / KV store later without changing the orchestrator.

Harder: adding a new memory type (e.g. "preference") requires a
Protocol + concrete impl + a slot on `MemoryStores`. The cost of
doing it right is two files.

---

## ADR-022: Kokoro 82M as the production TTS (per ADR-004)
Status: Accepted
Date: 2026-07-31

### Context
ADR-004 chose Kokoro 82M (Apache-2.0, by hexgrad) as the production
TTS. Phase 3 implements the path.

### Decision
* `apps/brain/src/assistant/tts/service.py` ships the `KokoroTtsService`
  (production, lazy-loads the model from `~/Library/Application
  Support/assistant/models/`), the `StubTtsService` (test fake —
  produces a 500 ms tone), and the `TtsService` Protocol that
  everything depends on.
* `TtsDispatcher` runs the synthesis in `asyncio.to_thread` and
  publishes `TtsStart` / `TtsAudio` / `TtsEnd` IPC events on the
  existing publisher fan-out, so the Tauri shell *and* the audio
  bridge receive the same audio stream.
* When the model isn't installed, the orchestrator's
  `KokoroTtsService.synthesize` raises `FileNotFoundError`; the
  orchestrator catches that and falls back to the stub so the rest of
  the pipeline still gets Tts events (the stub's 500 ms tone is enough
  to verify audio playback end-to-end).

### Phoneme IDs (forward-compat)
Kokoro exposes a tokenizer that we can call to extract phoneme IDs
ahead of synthesis. The TtsAudio schema carries an optional
`phoneme_ids: list[int]` field; the dispatcher populates it when the
production service provides them. Phase 3.2's `LipSync.ts` already
maps ARKit viseme indices onto Kokoro's positional phoneme bucket.
When real phoneme streams arrive, the avatar's lip sync becomes
exact; for now it falls back to audio-amplitude.

### Consequences
Easier: a single Protocol + dispatcher in the brain; the rest of the
codebase only sees the TtsStart/TtsAudio/TtsEnd envelope.

Harder: real phoneme ID mapping (per-phoneme timing) requires Kokoro
to expose its per-phoneme duration — which it doesn't in the public
API yet. We track this in `docs/ROADMAP.md` as a Phase 6+ polish
item.

---

## ADR-023: Procedural Three.js head as the v0.1 avatar
Status: Accepted (deliberate, scope-bounded)
Date: 2026-07-31

### Context
The plan's Phase 3 calls for a VRM 1.0 model with ARKit visemes.
The `apps/shell/src/avatar/` module ships a `loadVRM(url)` method
already, but the v0.1 avatar is a procedural Three.js head built
from primitives (sphere head, eye spheres, ellipsoid mouth). This
avoids:

* Picking and shipping a CC0/CC-BY VRM model in the repo (legal + size
  questions).
* Pulling the `@pixiv/three-vrm` runtime cost (the JS is large and
  required only when we actually load a VRM file).

### Decision
Phase 3.2 ships the procedural head. Phase 4 swaps it for a real VRM
via `VRMRenderer.loadVRM(url)`. The rest of the avatar pipeline
(idle, lip sync, IPC) is unchanged. The Tauri shell's `package.json`
already declares `three` and `@pixiv/three-vrm` as deps; the latter is
loaded lazily inside `loadVRM()`.

### Consequences
Easier: no model files in the repo, no licensing questions, instant
first paint. The avatar can still express mouth movement, eye
blinking, and breathing — enough to verify the full audio + lip-sync
pipeline end-to-end.

Harder: ARKit viseme precision is approximate (driven by amplitude
fallback, not per-phoneme timing). Phase 4 ships a real VRM with
proper viseme blendshapes.

---

## ADR-024: Silhouette-driven click-through via runtime NSWindow subclass
Status: Accepted
Date: 2026-07-31

### Context

Phase 4.3 leaves the panel "fully clickable" — the entire 280×360
NSPanel surface intercepts mouse events. Users expect only the
avatar silhouette to be interactive; everywhere else the panel
should let the click fall through to the window behind (a
browser, an IDE, a chat app). The plan called for
`hitTest(_:)` returning `nil` outside the avatar silhouette
with the silhouette recomputed every 200 ms.

Phase 4.4 implements this. The constraints:

* The hit-test must be fast — `hitTest:` runs for every mouse-move
  event AppKit delivers. The sample must be O(1) in the panel
  size.
* The silhouette must be owned by the renderer (it's the renderer
  that knows where the avatar is). The Rust side only stores
  what it's told.
* We can't replace the existing NSWindow (that would tear down
  the WKWebView, the AppKit-managed state, KVO observers, etc.).
  We need to install an override in place.

### Decision

Three pieces:

1. **Renderer publishes the silhouette.** `VRMRenderer.ts` keeps
   a 56×72 offscreen canvas, draws the live canvas into it
   every 200 ms, alpha-thresholds the pixels, packs the bits
   into a 504-byte `Uint8Array`, base64-encodes it, and emits
   `assistant://silhouette_update` via `emit()` from
   `@tauri-apps/api/event`. The mask is row-major, packed bits,
   top-left origin.

2. **Rust stores the latest mask.** `silhouette.rs` keeps a
   `Mutex<Silhouette>` and exposes `update(Silhouette)` and
   `current() -> Silhouette`. `ipc.rs::silhouette_event_loop`
   subscribes to the Tauri event and forwards decoded masks
   into the store.

3. **Runtime NSWindow subclass.** `click_through.rs` declares
   `AssistantPanel` via `objc::declare::ClassDecl::new`,
   registers it once, and adds a `hitTest:` method that:
   - reads the current mask;
   - if empty, returns the window (user can drag);
   - otherwise samples the mask at the cursor's window-space
     point (with Y-flip to convert from macOS bottom-left to
     mask top-left coords);
   - returns the window for opaque pixels and `nil` for
     transparent ones.
   The existing NSWindow is reclassified to `AssistantPanel`
   via `object_setClass(obj, class)`, which preserves all
   AppKit-managed state.

The hit-test is O(1): one `u32 → byte → bit` lookup per click.

### Consequences

Easier: the panel's click region tracks the live avatar (so
mouth-open animations, eye blinks, and mood-driven head tilts
all keep the hit region in sync with the visible shape); the
WebView itself is `pointer-events: none` so React event
handlers never fire on the avatar; drag still works because
`setMovableByWindowBackground:YES` plus returning the window
from `hitTest:` for opaque pixels tells AppKit to start a
drag.

Harder: a 200 ms cadence means a fast blink might miss its
hit-region update (the eye is open at the moment of click but
the cached mask says closed, or vice-versa). For v0.1 this is
fine — clicks on a 200 ms-cadence mask are accurate within
~120 ms, which is below human perception for a single click.
The mask is small enough (504 bytes) that we can publish it
at 60 Hz later if needed.

Trade-off note: an alternative was to read the framebuffer
back synchronously on every `hitTest:`. That would be
accurate but costs a GPU→CPU copy per mouse-move event
(>5 MB/s on a Retina display). The cached-mask design is
~50,000× cheaper and stays under budget.

---

## ADR-025: SIGTERM-before-SIGKILL on brain shutdown
Status: Accepted
Date: 2026-07-31

### Context

The pre-Phase-4.4 supervisor called `child.kill()` (SIGKILL) on
shutdown. SIGKILL doesn't give the Python interpreter a chance
to flush the asyncio event loop's log handlers, close the
LanceDB connection cleanly, or close the SQLite WAL. On a
crash-restart loop, the SQLite WAL can end up with a stale
header that requires manual `sqlite3` recovery.

### Decision

`supervisor::try_graceful_shutdown` first sends SIGTERM via
`libc::kill` (the brain's Python signal handler installs a
shutdown coroutine that drains the IPC socket, writes the
final episodic turn, and exits). The supervisor waits up to
2 seconds for `try_wait()` to succeed, then escalates to
SIGKILL.

### Consequences

Easier: clean exits leave a consistent filesystem state;
restart loops converge faster because the brain doesn't
spend its first 200 ms recovering from a half-written WAL.

Harder: SIGTERM takes 50-200 ms to be honoured by the brain
(brain has to finish its current turn's `await`). On a
visible hang the user perceives a slightly longer quit time.
The 2-second hard deadline is the safeguard.

---

## ADR-026: PydanticAI as the agent framework (provider-independent Brain Runtime)
Status: Accepted
Date: 2026-08-02

### Context

Phase 5.5 replaces the reasoning engine. Claude Code is no
longer the implementation target. The Brain Runtime is the
permanent intelligence layer (reasoning, planning, tool
execution, MCP, skills, future memory/OCR/screen/automation);
the reasoning provider is replaceable and today is MiniMax
via an OpenAI-compatible endpoint.

Per the project's open-source-first rule, we evaluated mature
frameworks before choosing. The comparison (as of 2026-08):

| Framework | Lang | Stream | MCP | Tools | Cancel | Embed | License | Notes |
|---|---|---|---|---|---|---|---|---|
| **PydanticAI** | Python | ✅ native | ✅ `MCPToolset` | ✅ typed | ✅ asyncio | ✅ lightweight | MIT | Pydantic team; model-agnostic |
| LangGraph | Python | ✅ | via LangChain | ✅ | ✅ | ⚠️ heavy | MIT | graph abstraction is overkill for a single-agent loop |
| OpenHands | Python | ⚠️ | ✅ | ✅ | — | ❌ whole platform | MIT (core) | Docker/sandbox/web-UI app, not embeddable |
| OpenManus | Python | ⚠️ | ⚠️ | ✅ | — | ❌ research-style | MIT/Apache | monolithic CLI agent; not production-embeddable |
| BeeAI | Python+TS | ✅ | ✅ | ✅ | ✅ | ⚠️ | Apache-2.0 | strong, but younger + heavier than PydanticAI |
| Mastra | TypeScript | ✅ | ✅ | ✅ | ✅ | ❌ wrong lang | Apache-2.0 | brain is Python; disqualified on language |
| Atomic Agents | TypeScript | — | — | ✅ | — | ❌ wrong lang | MIT | brain is Python; disqualified on language |

### Decision

PydanticAI (`pydantic-ai-slim`, MIT). The brain's `AgentBackend`
Protocol is unchanged; a new `PydanticAgentBackend`
(`apps/brain/src/assistant/brain/pydantic_backend.py`) implements it.
`get_backend()` returns it. The model provider is a thin
OpenAI-compatible client configured from `settings.llm`
(`base_url`, `model`, `api_key`). No MiniMax-specific code exists above
that module — swapping providers is a config change (see
`docs/BRAIN_RUNTIME.md`).

### Consequences

Easier: OpenAI-compatible providers work out of the box; streaming is
token-delta native; MCP is first-class (`MCPToolset`); cancellation is
plain asyncio (barge-in cancels the run task); MIT-licensed like the
rest of the project; lightweight enough for an always-on desktop
process.

Harder: PydanticAI is younger than LangGraph (fewer production stories,
though it is the Pydantic team's own framework). MCP servers that fail
to start abort a run in PydanticAI, so the backend prunes unreachable
servers at boot. The retired `ClaudeCodeBackend` remains in the tree
for reference but is no longer wired.

---

## ADR-027: Streaming TTS + phoneme-driven lip sync (Phase 5.5)
Status: Accepted
Date: 2026-08-02

### Context

Phase 5.5 requires the avatar to begin speaking before the model
finishes generating, and to lip-sync from real phonemes (not fake
mouth opening). The pre-5.5 brain synthesised the whole response after
the turn completed and drove the mouth from audio amplitude.

### Decision

- **Streaming TTS** — `StreamingTtsRunner` (`assistant.tts.service`)
  synthesises each complete sentence the moment it closes (Kokoro in a
  thread) and publishes `TtsAudio` immediately. ONE `TtsStart` opens the
  turn's audio session; ONE `TtsEnd` closes it — the shell's "one
  session per turn" invariant is preserved while audio streams early.
- **Phoneme → viseme** — `KokoroTtsService` phonemizes each sentence
  (IPA) and maps phonemes to ARKit-style viseme indices (0..5) aligned
  linearly across the audio. Each `TtsAudio` carries `visemes` (one per
  ~20 ms frame). The renderer's `WebAudioPlayer` schedules viseme
  callbacks in sync with playback; `AvatarController` applies the
  correct mouth shape per viseme.
- **Barge-in** — the shell stops local audio immediately and sends
  `InterruptMsg` to the brain; the orchestrator cancels the
  `StreamingTtsRunner` (drops the queue, emits `TtsEnd(cancelled=True)`)
  and the backend stream. No queued audio plays after the interrupt.

### Consequences

Easier: speech starts ~1-2 s into generation for multi-sentence
responses (measured 2 s warm to first audio); lip sync is driven by
real Kokoro phonemes; barge-in is instantaneous (<30 ms in tests).

Harder: per-phoneme timing is approximated by a linear alignment across
the audio (Kokoro trims batch silence), not a true per-phoneme duration
map — good enough for believable mouths at 20 ms cadence. When the
model ignores the `[SPEAK]` directive, the dialogue layer's flush
fallback delivers the whole response at end-of-turn (TTS still streams
audio in chunks, just not as early); the strengthened directive makes
MiniMax wrap speech reliably.

---

## ADR-028: VoiceProcessingIO is opt-in; the bridge captures passively
Status: Accepted
Date: 2026-08-02

### Context

The assistant listens continuously. With `setVoiceProcessingEnabled(true)`
the bridge's `AVAudioEngine` input runs VoiceProcessingIO (VPIO), macOS's
voice-call / communications mode. In that mode the OS attenuates
("ducks") every other app's output — music, YouTube, browsers, games,
external speakers and Bluetooth alike — so the user's media playback
drops whenever the assistant is listening. The only platform controls for
this are *ducking levels* (`AVAudioVoiceProcessingOtherAudioDuckingLevel`:
default/min/mid/max); there is no "no ducking" mode. Continuously-listening
desktop assistants (Siri, ChatGPT Desktop, Raycast AI, Cursor Voice) all
capture raw PCM without VPIO and do AEC in software or rely on gating.

### Decision

- The audio bridge captures via a **plain AVAudioEngine input tap** (raw
  PCM, recording-app semantics). VoiceProcessingIO is **off by default**;
  the CLI flag is now `--voice-processing` and is opt-in.
- The existing software DSP chain (fixed 6× pre-gain + tanh soft-clip +
  ~120 Hz high-pass) remains the mic-conditioning path; it was already
  calibrated to the low-gain MacBook mic independent of VPIO.
- When VPIO is opted into, the bridge pins the macOS 14+
  `voiceProcessingOtherAudioDuckingConfiguration` to
  `enableAdvancedDucking: false, duckingLevel: .min` — the least the OS
  allows, defense-in-depth only.

### Consequences

Easier: the assistant is a passive listener — it never puts macOS into a
voice-call audio state, so playback volume of every other app is
untouched. Matches the platform best practice used by Siri/ChatGPT/
Raycast/Cursor. Removes the 5+ channel VPIO tap format quirk.

Harder: no hardware AEC/AGC/NS. AEC is not materially lost — VPIO's AEC
needs the far-end signal rendered through its output element as the echo
reference, and this engine renders silence (TTS plays through the shell's
WebAudioPlayer), so ~0 dB was being cancelled anyway (same documented
mechanism as screenpipe/screenpipe#3938). The software chain covers gain +
mains-hum; wake-gating + the FSM's barge-in path cover self-hearing as
before. Re-check mic levels when the default input device changes
(`--dump-audio`).

---

## ADR-029: The bridge follows the macOS default input device
Status: Accepted
Date: 2026-08-02

### Context

`AVAudioEngine` binds its input node to the system's default input device
at engine start and does not follow later changes. The bridge therefore
locked onto whatever mic was default at boot (in practice the iPhone
Continuity mic) and kept a stale device — delivering silence/zeros — when
the user switched the input in System Settings or the mic disappeared
(Continuity mic sleeping, Bluetooth/USB unplugged). Professional desktop
apps (Siri, FaceTime, Zoom, Discord, Slack, ChatGPT Desktop) always follow
the current default input; the assistant must behave the same, with no
in-app device configuration, no restart, and no manual refresh.

### Decision

- `AudioEngine` registers **event-based** CoreAudio listeners (no polling)
  on `kAudioObjectSystemObject`:
  - `kAudioHardwarePropertyDefaultInputDevice` — fires when the user
    changes the input device, when the current default disappears, and when
    macOS re-nominates a new default after a connect/disconnect.
  - `kAudioHardwarePropertyDevices` — fires on any device
    connect/disconnect; a no-op unless the default actually changed.
- On change, when the default differs from the bound device:
  1. stop the engine (graceful stop of the existing capture session),
  2. if there is currently **no default input** (`kAudioObjectUnknown`),
     pause and wait for the next device event,
  3. recreate the capture graph with a fresh `AVAudioEngine` (a new engine
     resolves the current default at start) and restart it,
  4. log the transition and resume on the new device.
- The `frames` `AsyncStream` survives a rebuild, so the consumer, VAD,
  wake word, STT, and Brain Runtime are untouched — switching is seamless
  and needs no restart.
- No device names are ever hardcoded; the current default device is read
  from the system on every reconfiguration.

### Consequences

Easier: the assistant behaves like Siri/Zoom/Discord — it follows whatever
macOS considers the default input, recovers automatically from device loss
(Continuity sleeps, Bluetooth/USB unplug, phone call), and never requires
in-app mic configuration or a restart.

Harder: the capture graph is rebuilt on a device switch (a few ms of
pause while the engine restarts); this is intentional and imperceptible.
Aggregate/Continuity devices present varying channel counts and sample
rates — the existing downmix + resample DSP already handles any format, and
the DSP filter state is reset per rebuild. Device-change events are
serialised on a dedicated CoreAudio dispatch queue so engine stop/start
never races the audio render thread.

---

## ADR-030: WebAudioPlayer keeps the session open across TTS chunk gaps
Status: Accepted
Date: 2026-08-02

### Context

Streaming TTS publishes one audio chunk per sentence, and the brain
synthesises sentences sequentially (Kokoro in a thread), so chunks arrive
with gaps of ~1 s (occasionally several seconds for a long sentence). The
shell's `WebAudioPlayer` plays chunks serially and marks the session
finished when its queue drained: `pump()` set `playing = false` the moment
no chunk was queued. `enqueue()` then returned early for every later chunk,
so the FIRST time a short sentence was followed by a longer synthesis gap,
the player silently dropped every remaining chunk of the turn. Speech
stopped mid-response — "parts of sentences are missing" — and each turn
restarted from scratch, sounding fragmented.

The microphone/device-following work (ADR-028/029) does not touch the
output path (the bridge's engine is input-only; the output device is not
held or reconfigured), but the per-sentence gap pattern made the latent
drop bug reachable, so the symptom surfaced right after that work landed.

### Decision

`playing` now represents the **session state**, not queue-emptiness:

- `startSession()` opens the session (`playing = true`).
- `interrupt()` (barge-in, new turn, stop) closes it and clears the queue.
- `pump()` resolving the drain promise when the queue empties does **not**
  flip `playing` — the session stays open so the next chunk, whenever it
  arrives, is queued and played.

### Consequences

Easier: speech streams across sentence boundaries again — a short sentence
followed by a long synthesis only causes a brief natural pause, never a
permanent cut-out. The one-`TtsStart`/one-`TtsEnd` contract, barge-in
behaviour, and the rest of the playback architecture are unchanged.

Harder: nothing meaningful — the `whenDrained` promise is not consumed by
the manager, so keeping the session open has no caller-visible effect other
than the intended streaming continuity. Covered by a regression test
(`src/conversation/WebAudioPlayer.test.ts`) that fails on the old
`playing = false` behaviour and passes on the fix.

---

## ADR-031: Self-speech suppression breaks the echo loop
Status: Accepted
Date: 2026-08-02

### Context

Passive mic capture (ADR-028) has no echo cancellation, so the assistant's
own TTS output plays out the speakers and back into the mic. The bridge's
Silero VAD detects it, WhisperKit transcribes it, and the Phase 6
continuous-conversation auto-wake (`onVadSpeech` in Idle → Listening, then
`onFinalTranscript` → new turn) fed the assistant's own words back to the
LLM as if the user had said them. The result was an endless loop: the
assistant answered, the mic transcribed the answer (e.g. "Of course,
friend."), a new turn opened, the assistant answered again — repeating
every ~3 s, sounding like stuttering, and never actually serving the user's
real request. Confirmed in logs: `Speaking → Idle → Listening → Thinking →
Speaking` cycling, with `stt.final` texts that were the assistant's own
words.

### Decision

The ConversationManager opens a **self-speech suppression window**:

- Entered when the assistant starts speaking (`onTtsStart`) and extended
  `selfSpeechSuppressionMs` (default 3000 ms) past `onTtsEnd`.
- While the window is active:
  - `onVadSpeech` in Idle does NOT auto-wake (our echo, not the user).
  - `onFinalTranscript` / `onPartialTranscript` are ignored (our echo's
    transcript, not the user's).
- A real barge-in (`interrupt()`) clears the window so the interrupting
  user's follow-up speech is heard immediately.

This leaves the user's actual question answered in full and prevents the
echo from opening new turns. VAD barge-in during Speaking is unchanged
(the echo does not reach the VAD threshold mid-playback in practice; the
window's transcript suppression would still block any looped final).

### Consequences

Easier: the assistant answers once and stops; no more "friend" loop, no
more stutter from rapid re-turns; the user's questions are answered
correctly. Continuous-conversation mode still auto-wakes for real user
speech after the window.

Harder: for `selfSpeechSuppressionMs` after the assistant finishes, a
handsfree follow-up is ignored (the user waits a moment or says the wake
phrase). A real AEC (e.g. a working VPIO echo reference) would remove the
need for the window entirely and restore instant follow-up. Covered by
regression tests in `src/conversation/ttsPipeline.test.ts` and the updated
continuous-conversation test in `ConversationManager.test.ts`.

---

## ADR-032: Migrate the reasoning provider to MiniMax-M2.7-highspeed
Status: Accepted
Date: 2026-08-02

### Context

Phase 5.5 runs the Brain Runtime on MiniMax-M3 (the frontier multimodal
model, 1M context). For a spoken, low-latency desktop companion the 
deciding factors change: the model is called once per turn, first-token
latency and generation throughput dominate the conversation feel, and
the multimodal inputs M3 adds are unused (no image/video turns yet).

MiniMax's official model list offers **MiniMax-M2.7-highspeed** — the
low-latency M2.7 variant: identical output quality to M2.7, ~100 tps
(vs ~60 tps for M2.7/M3), 204,800-token context, same OpenAI-compatible
endpoint (`https://api.minimax.io/v1`). The agent framework, the
`AgentBackend` Protocol, and every subsystem above the backend are
provider-agnostic — swapping models is a `[llm] model` config change.

### Decision

Set the default `[llm] model` to `MiniMax-M2.7-highspeed`. Verified
directly against the live API before the change: the model id resolves,
streaming works (SSE), OpenAI `tools` function-calling works, and
`thinking: {"type": "disabled"}` is ACCEPTED but IGNORED (thinking stays
on for M2.x, per the official docs).

The behavioural consequence is the second part of the decision: the
backend's streaming `_ThinkStripper` becomes the **primary** defence
against `<think>` blocks leaking into the dialogue stream (it was a
safety net on M3, which honoured `thinking: disabled`). PydanticAI's
`all_messages()` history already preserves the full assistant message —
including think content — exactly as MiniMax requires for multi-turn
function calls.

### Consequences

Easier: lower latency and higher throughput per turn (a 100-tps model
makes streaming TTS start earlier); M3 remains a one-line config swap
for multimodal or 1M-context work; no API/schema changes.

Harder: `disable_thinking` no longer skips reasoning tokens for M2.x —
the stream carries `<think>` blocks that the stripper must remove, and
the cost of generated thinking tokens is unavoidable on M2.x. The
stripper is covered by unit tests (`test_pydantic_backend.py`) that
remain green.

---

## ADR-033: Layered, data-driven persona (system-prompt personality)
Status: Accepted
Date: 2026-08-02

### Context

The companion spoke like a generic LLM: one hardcoded system-prompt
prefix, no consistent identity, no persistent personality. The task:
personality must originate at the system-prompt level (not a per-turn
post-processing rewrite), future companions must be configurable without
touching orchestration code, and the dialogue layer must stay a
speech-only cleanup.

### Decision

Introduce `assistant.persona.Persona` — a data-driven persona rendered
into a **layered system prompt**:

```
System Identity → Personality → Behaviour → Speech Style → Memory
```

- `[assistant]` block → identity (name, description).
- `[personality]` block → warmth/curiosity/humour/enthusiasm/formality/
  verbosity scalars (0..1), each mapped to natural-language prose.
- `[speech]` block → contractions, expressive level, pacing.
- The `[SPEAK]` directive lives in the Speech Style layer, so the
  dialogue layer's contract (pinned by tests) is preserved.
- The Memory layer teaches the model what to remember and the
  `[MEMORY]` note format.

`BrainOrchestrator` takes a `persona=` argument; `__main__.py` builds it
from settings. No provider-specific code, no orchestration change for a
new companion.

### Consequences

Easier: a companion's personality is a config file; the identity is
stable and consistent across every turn; the layered structure keeps each
layer focused and editable.

Harder: the prompt is longer (more tokens per turn); the persona must
keep satisfying the dialogue-directive regression test. The memory layer
is the contract for the extraction system (ADR-034) — a persona that
drops the `[MEMORY]` convention silently disables durable-fact capture.

---

## ADR-034: Memory extraction + relevance-filtered retrieval
Status: Accepted
Date: 2026-08-02

### Context

Phase 6 memory persisted raw turns but nothing taught the assistant what
to remember: no durable-fact extraction, the semantic store was never
populated, and semantic hits were injected without a relevance check — so
the context could drown in unrelated chunks and the assistant never
"knew" the user's name, preferences, or projects across sessions.

### Decision

Two improvements, both provider-independent:

1. **Extraction via internal `[MEMORY]` notes.** The persona's Memory
   layer instructs the model to emit internal notes (never in `[SPEAK]`):
   `[MEMORY]category: key = value | confidence=N[/MEMORY]`. A tolerant
   parser (`assistant.memory.extraction`) handles compound
   `|`-separated blocks; `MemoryManager.remember_notes` applies a hard
   allowlist (known category, confidence ≥ `memory_confidence`, sane
   length) before persisting as profile facts. The dialogue layer strips
   `[MEMORY]` so a note can never be spoken — including via the
   no-`[SPEAK]` flush fallback.
2. **Relevance-filtered retrieval + write path.** `SemanticStore.search`
   gains a `min_score` floor (cosine similarity for LanceDB, word-overlap
   for the in-memory fake). `append_turn` chunks each exchange (~800
   chars) and indexes it into the semantic store, so cross-session recall
   has data. `episodic_context` dedupes semantic hits against recent
   turns, and the assembled context is capped (~1400 chars).

### Consequences

Easier: the assistant remembers names/preferences/projects and recalls
them naturally across sessions; noise is filtered twice (prompt + hard
allowlist); unrelated memories never overwhelm the prompt.

Harder: extraction depends on the model following the `[MEMORY]` directive
(the persona is the contract); a second, independent LLM-based extractor
could be added later without changing the facade. Semantic indexing adds
one embedding call per turn (offloaded to a thread; already warm at boot).

---

## ADR-035: The shell supervisor restarts a crashed brain for its whole life
Status: Accepted
Date: 2026-08-02

### Context

The Tauri shell spawns the Python brain and "supervises" it, but the
supervisor's `watch_early_exit` only guarded the brain's first 5 seconds
of life, then returned. A brain that exited ANY time after that left the
shell orphaned: no IPC server, no audio bridge (a brain child), no wake
word — the user spoke and got neither an acknowledgment nor a response,
with no automatic recovery.

### Decision

`supervisor.rs` now runs a `supervise_loop` for the brain's entire
lifetime:

- The brain is restarted on EVERY exit (not just within the 5-second
  early-exit window).
- Exponential backoff (250 ms → max 15 s) prevents a crash-loop from
  hot-spinning; a brain that ran healthily ≥ 10 s resets the backoff.
- `stop_brain()` sets a stop flag and SIGTERMs the current brain pid
  (graceful, then SIGKILL after 2 s) so app exit still shuts the brain
  down cleanly.
- The restarted brain re-announces `BrainStatus(ready)` + `claude_code_
  session_started` on its own, so the shell's FSM recovers automatically.

### Consequences

Easier: a brain crash — process kill, OOM, unhandled exception — now
recovers in seconds without a user-visible restart; the assistant no
longer silently goes deaf.

Harder: a genuinely broken brain config (e.g. a permanent provider error)
now triggers a bounded restart loop (backoff capped at 15 s, never a hot
spin) instead of a single failure; the boot log makes the loop visible.

---

## ADR-037: VAD barge-in is suppressed while we are speaking (echo protection)
Status: Accepted
Date: 2026-08-03

### Context

Passive mic capture (ADR-028) has **no echo cancellation**: the assistant's
own TTS plays out the speakers and back into the mic. In a quiet room the
echo usually stays below the Silero VAD threshold, but in a noisy
environment (a classroom, a room with a video playing) the echo + ambient
noise clears it. The shell's `onVadSpeech` in Speaking/Thinking then
treated that as a user barge-in and called `interrupt()`, cutting the
assistant off mid-sentence. The user sees the FULL response in the speech
bubble (the bubble is fed the complete `speak_delta`) but the spoken audio
stops partway — "the response only appears partially."

ADR-031 suppressed the assistant's own *transcripts* during self-speech but
left the *VAD barge-in* path ungated, on the assumption that "the echo does
not reach the VAD threshold mid-playback in practice." Noisy rooms
disproved that.

### Decision

`onVadSpeech` in the Speaking and Thinking cases now checks
`isSelfSpeechActive()` (true while TTS is playing and for
`selfSpeechSuppressionMs` after): while it is true, a VAD "speech" is our
own echo, so we do NOT barge in — the response plays out in full. A real
interruption (the explicit `interrupt()` path — manual key, or a future
confirmed-transcript barge-in) still works and clears the suppression
window so the user's follow-up is heard immediately.

### Consequences

Easier: the assistant never cuts itself off; responses play to completion
even in noisy rooms; the bubble and the audio always agree.

Harder: while the assistant is speaking (and for ~3 s after), VAD alone
cannot barge in — with passive capture there is no way to distinguish our
own voice from the user's at the VAD layer. Genuine mid-speech
interruption requires an explicit interrupt source or a future software
AEC. This matches how AEC-less voice assistants must behave.
