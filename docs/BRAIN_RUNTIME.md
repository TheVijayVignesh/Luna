# Brain Runtime (Phase 5.5)

This document is the canonical reference for the **provider-independent
Brain Runtime** — the permanent intelligence layer of the desktop
companion. It supersedes the Phase 5.4 "Claude Code Runtime" as the
project's reasoning engine while keeping the surrounding architecture
intact.

## What changed

| | Phase 5.4 (superseded) | Phase 5.5 (current) |
|---|---|---|
| Reasoning engine | Claude Code (`claude-agent-sdk`) | PydanticAI agent framework |
| Provider | Anthropic endpoint via Claude Code | **OpenAI-compatible provider** (today MiniMax-M2.7-highspeed) |
| Provider coupling | Claude-specific backend | thin OpenAI-compatible client; nothing above the backend names a vendor |
| Turn lifecycle | persistent `ClaudeSDKClient` session | persistent in-process message history |
| TTS | synthesised after the turn completes | **streaming** — sentences synthesise as they stream, speech begins before generation completes |
| Lip sync | amplitude faking | **phoneme-driven visemes** (Kokoro phonemes → ARKit viseme indices per ~20 ms) |
| Barge-in | SDK `interrupt()` | cancels the reasoning stream AND the streaming TTS worker |

The `AgentBackend` Protocol, the IPC wire format, the dialogue layer,
the `ConversationManager`, and the renderer are **unchanged**. Only the
engine behind `AgentBackend` moved, plus the TTS/audio path became
fully streaming.

## Why PydanticAI (see ADR-026)

PydanticAI was chosen over OpenHands, LangGraph, Mastra, BeeAI, Atomic
Agents, and OpenManus after the open-source-first evaluation in
`docs/DECISIONS.md`. The decisive factors:

- **Python-native and embeddable** — a lightweight library (not a whole
  platform), built by the Pydantic team that maintains the validation
  layer of virtually every other agent framework.
- **Native OpenAI-compatible support** — the provider is a thin
  OpenAI-compatible client, so MiniMax today and Claude / OpenAI /
  Gemini / DeepSeek / a local model tomorrow are a config change, not an
  architectural change.
- **Streaming first** — token-delta streams map directly onto the
  dialogue layer.
- **First-class MCP** (`MCPToolset`) with stdio + streamable HTTP.
- **Cancellation is plain asyncio** — barge-in cancels the run task.
- **MIT license**, actively maintained.

## Architecture

```
┌────────────────────────────────────────────────────────────────────┐
│  PydanticAgentBackend  (apps/brain/.../brain/pydantic_backend.py)  │
│                                                                    │
│  • Provider-independent. The only vendor-specific code is a thin   │
│    OpenAI-compatible client built from settings.llm.               │
│  • In-process message history replayed per turn (persistent        │
│    session, no per-turn subprocess).                               │
│  • Streaming `<think>` stripper (PRIMARY defence — MiniMax-M2.7-highspeed  │
│    cannot disable thinking, ADR-032).                                     │
│  • MCP toolsets built from the McpRegistry; servers that can't     │
│    start are pruned at boot (never abort the conversation).        │
│  • Permission gate runs in MCP `process_tool_call` before a tool   │
│    executes (defense in depth with the orchestrator).              │
└───────────────┬────────────────────────────────────────────────────┘
                │ StreamEvent: text_delta / tool_use / tool_result /
                │ interrupt / end
┌───────────────▼────────────────────────────────────────────────────┐
│  BrainOrchestrator  (apps/brain/.../brain/orchestrator.py)          │
│                                                                    │
│  • Dialogue layer: [SPEAK]…[/SPEAK] extraction (spoken text).       │
│  • speak_delta → shell (speech bubble) + sentence segmenter.       │
│  • StreamingTtsRunner: complete sentences synthesise as they       │
│    stream → one TtsStart / N×TtsAudio / one TtsEnd per turn.       │
│  • Memory: episodic + semantic + knowledge folded into each turn.  │
│  • Interrupt: cancels the reasoning stream AND the TTS worker.     │
└───────────────┬────────────────────────────────────────────────────┘
                │ Hello carriers (speak_delta, tts_*, turn_completed)
┌───────────────▼────────────────────────────────────────────────────┐
│  IPC server → Tauri shell → renderer (unchanged)                    │
└────────────────────────────────────────────────────────────────────┘
```

### Provider independence

The whole brain sees only the `AgentBackend` Protocol
(`apps/brain/src/assistant/brain/backend.py`). `get_backend()` returns
`PydanticAgentBackend`; the retired `ClaudeCodeBackend` remains in the
tree for reference. Swapping the provider means editing the `[llm]`
block in `~/.assistant/config.toml`:

```toml
[llm]
provider = "openai-compatible"
base_url = "https://api.minimax.io/v1"
model = "MiniMax-M2.7-highspeed"   # ADR-032; "MiniMax-M3" is a one-line swap
api_key = "…"            # or ASSISTANT_LLM_API_KEY
disable_thinking = true  # M3 honours this; M2.x accepts but ignores it
```

Nothing above the backend layer changes.

### Streaming pipeline (text + speech)

1. `run_turn()` streams the backend; each `text_delta` runs through the
   dialogue layer.
2. Spoken chunks are segmented into sentences on `. ! ? \n`; each
   complete sentence is enqueued to the `StreamingTtsRunner`.
3. The runner synthesises each sentence (Kokoro, in a thread) as soon as
   it closes and publishes `TtsAudio` chunks immediately — the avatar
   begins speaking before the model finishes generating. ONE
   `TtsStart` opens the turn's audio session; ONE `TtsEnd` closes it.
4. If the model omits `[SPEAK]` tags (directive non-compliance), the
   dialogue layer's flush fallback delivers the whole response at
   end-of-turn — the TTS still streams audio in chunks, just not as
   early. The strengthened directive makes MiniMax wrap speech reliably.

### Lip sync (phoneme → viseme)

`KokoroTtsService` phonemizes each sentence (IPA) and maps phonemes to
ARKit-style viseme indices (0..5) aligned linearly across the audio. Each
`TtsAudio` event carries a `visemes` list (one index per ~20 ms frame).
The renderer's `WebAudioPlayer` schedules one viseme callback per 20 ms
in sync with playback; `AvatarController` applies the correct mouth
shape (`aa/oh/ou/ee/ih`) per viseme instead of amplitude faking.

### Output level — broadcast loudness normalization

Root cause of the quiet output: Kokoro's raw synthesis is genuinely quiet
(measured ~-22.5 LUFS integrated, ~-7 dBFS peak, ~15 dB crest factor).
Downstream nothing adds level — the shell's `WebAudioPlayer` plays the
received Float32 at unity through the system default output, so the
assistant sat ~8 LU quieter than a typical YouTube video / voice assistant
(~-14 LUFS).

Naive fixes (multiply samples, tanh soft-clip, high-gain soft-knee) either
clip or squash the whole signal — measured 75-78% THD — because a fixed
gain pushes ordinary speech far past the limiter's knee.

The fix is the broadcast chain in `assistant/tts/dsp.py`:

1. **Measure** integrated loudness with `pyloudnorm` (ITU-R BS.1770 LUFS).
2. **Loudness-normalize** to a -14 LUFS target with a single *linear* gain.
   A scalar multiply is transparent — zero added distortion.
3. **True-peak limit** to -1 dBTP with a lookahead brick-wall limiter
   (4x oversample for inter-sample peak detection, instant attack, slow
   release). Below the ceiling the signal is bit-identical; only transient
   overshoots are shaved by <1 dB.

Applied once per sentence (whole-utterance loudness, re-sliced into the
original frames preserving `visemes`/`flush`), so loudness is consistent
between utterances. Verified end-to-end on the streamed audio: **-14.8 LUFS
integrated, -1.0 dBFS true peak, 0.0% THD** on a pure tone. Near-silent
input passes through at unity gain (no noise amplification).

Playback already routes through the WebAudio `AudioContext.destination`
(the system default output device); the system output volume is the master
level control.

### Barge-in

The shell's `ConversationManager.interrupt()` stops local audio
immediately and, via the new `brain_cancel_turn` Tauri command, sends an
`InterruptMsg` to the brain. The orchestrator cancels the
`StreamingTtsRunner` (drops the queue, emits `TtsEnd(cancelled=True)`)
and the backend's in-flight stream. No queued audio ever plays after the

#### Barge-in stream-close fix (Phase 6)

PydanticAI's `run_stream` wraps its internal `Graph.iter` in AnyIO cancel
scopes. The old `interrupt()` cancelled the pending stream-read task
**from a different task**, which triggered
`RuntimeError: Attempted to exit cancel scope in a different task` and
`aclose(): asynchronous generator is already running` — corrupting the
turn with `GeneratorExit` and leaving the shell FSM stuck in Error (no
response to the user).

Fix: `PydanticAgentBackend.interrupt()` now only sets a cancellation flag
and an `asyncio.Event`. `send()` waits on the event **in its own task**
and cancels the PydanticAI read there, so the cancel scope is always
entered and exited in one task. Any `GeneratorExit` / close race raised
during barge-in teardown is converted to a clean `interrupt` event. The
orchestrator's `finally: stream.aclose()` is also best-effort
(`except BaseException`). Regression test:
`test_barge_in_interrupt_does_not_raise_generator_exit`.
interrupt.

## Layered persona (Phase 7 polish)

The companion's personality is not a hardcoded prompt string. It is a
data-driven persona — `[assistant]` / `[personality]` / `[speech]` blocks in
`~/.assistant/config.toml` — rendered into a **layered system prompt** by
`assistant.persona.Persona` (ADR-033):

```
1. System Identity      who the companion is (name, description)
2. Personality Layer    warmth/curiosity/humour/enthusiasm/formality/verbosity
3. Behaviour Layer      long-term-companion behaviour (memory use, honesty)
4. Speech Style Layer   spoken-first output + the mandatory [SPEAK] directive
5. Memory Layer         what to remember, what to skip, [MEMORY] note format
6. Relevant Memories    injected per turn (MemoryManager)
7. Current Conversation replayed message history (PydanticAI)
8. Current User Request the user's turn text (orchestrator)
```

Layers 6-8 are assembled at runtime; `persona.py` renders 1-5. The
orchestrator takes a `persona=` argument; `__main__.py` builds it from
settings. A new companion character is a config change, not a code change.
The `[SPEAK]` directive lives in the Speech Style layer, so the dialogue
layer's contract (pinned by `test_dialogue_layer_directive.py`) is
preserved.

## Runtime contract (IPC)

The wire format is unchanged from Phase 5.4, with two additions:

**Shell → Brain:**
- `user_turn` (`UserTurnMsg`) — now delivered via the `brain_send_turn`
  Tauri command (the legacy `assistant://user_turn` event path never
  reached the brain).
- `interrupt` (`InterruptMsg`) — barge-in, delivered via
  `brain_cancel_turn`.

**Brain → Shell:** unchanged — `speak_delta`, `claude_code_token`,
`claude_code_end`, `claude_code_error`, `tts_start`, `tts_audio` (now
with `visemes`), `tts_end`, `turn_started`, `turn_completed`,
`claude_code_session_*`.

## Lifecycle

```
Application launches
   ↓
BrainOrchestrator.start()
   ├─ PydanticAgentBackend.start(system_prompt, session_id)
   │   ├─ OpenAI-compatible provider built from settings.llm
   │   ├─ MCP toolsets pruned to reachable servers
   │   └─ session_id captured (reused for every turn)
   ↓
User speaks → user_turn over IPC
   ↓
run_turn(): memory context → stream → dialogue layer → speak_delta
   → StreamingTtsRunner (sentences synthesise as they stream)
   ↓
turn_completed
   ↓
Application exits → backend.stop() closes the agent + toolsets
```

## Extension points

- **New provider** — change `[llm]` config only; nothing else.
- **New MCP server** — add it to the `McpRegistry`; it is wired
  automatically and pruned if unreachable.
- **Future memory / OCR / screen / automation** — register as tools or
  toolsets on the PydanticAI agent; they appear to the model without
  changing the pipeline.
- **Interactive permission grants** — the MCP `process_tool_call` gate
  currently auto-approves `ask` decisions; wire the shell's permission
  UI into it (Phase 7).
