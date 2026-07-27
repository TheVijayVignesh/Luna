# Shell Conversation (`apps/shell/src/conversation`)

## Purpose

The conversation orchestrator in the shell: the `ConversationManager`
(central FSM driver), the `ConversationStateMachine` (deterministic FSM),
adapters that bridge the renderer + WebAudio into the manager's
interfaces, the Tauri event adapters, and the Phase 6
`ConversationSessionManager` (continuous conversation). This is where
wake → listen → think → speak → idle lives on the shell side.

It does NOT: reason (the brain), capture audio (the bridge), or render the
avatar (companion).

## Public interface

### `ConversationManager`

- `state` / `generation` getters.
- `subscribe(listener) -> Unsubscribe`, `dispose()`.
- `async start()` / `async stop()`.
- `onWakeWord(word, confidence)` — Idle/Sleeping → WakeDetected →
  Listening; starts a session.
- `onPartialTranscript(transcript)` / `onFinalTranscript(transcript)` —
  drive Listening → Thinking + open the turn.
- `onSilenceTimeout()` — Listening → Thinking fallback.
- `interrupt(reason = "user_speech")` — barge-in. Fires from **Speaking and
  Thinking** (Phase 7: barge-in during reasoning was previously ignored and
  the user's follow-up lost). Also drops any sentences queued while a TTS
  session was opening, so the old response never plays after an interrupt,
  and resets the accumulated spoken text per Listening.
- `onVadSpeech()` — **echo protection (ADR-037)**: in Speaking/Thinking the
  VAD barge-in is skipped while `isSelfSpeechActive()` is true. Passive
  capture has no AEC, so during our own playback (and ~3 s after) VAD
  "speech" is our own echo — barging in would cut the response short
  (especially in noisy rooms). The explicit `interrupt()` path is
  unaffected and clears the suppression.
- `onTtsStart(voice, sampleRateHz, generationId)` / `onTtsAudio(samples,
  sampleRateHz, flush, visemes?)` / `onTtsEnd(cancelled)`.
- `onVadSpeech()` / `onVadSilence()` — VAD-driven; `onVadSpeech` in Idle
  auto-wakes when a session is active (Phase 6).
- `setMuted(muted)`, `async setSleeping(sleeping)`, `setConnected(connected)`.
- Test hooks: `__test_pushPartial`, `__test_pushFinal`,
  `__test__setClaudeCode`.

### `ConversationStateMachine`

Deterministic FSM over `ConversationState` (`Idle`, `WakeDetected`,
`Listening`, `Thinking`, `Speaking`, `Interrupted`, `Muted`, `Sleeping`,
`Error`, `Disconnected`, + future states). `transition(to, trigger,
expectedGeneration?, nowMs?) -> TransitionResult`; `forceState`;
`reset`; `generation` increments per active turn; `subscribe(listener)`.
**Illegal transitions throw** (by design).

### `ConversationSessionManager` (Phase 6)

`touch()` (activate/reset inactivity timer), `deactivate()`, `expire()`,
`isActive`, `onExpire` callback. Configurable `sessionTimeoutMs` (default
8 min). See [`sessionManager.ts`](sessionManager.ts) and
[`docs/CONVERSATION_SESSION.md`](../../../../docs/CONVERSATION_SESSION.md).

### Adapters (`adapters.ts`)

- `AnimationAdapter` — `IConversationAnimation`.
- `SpeechBubbleAdapter` — `IConversationBubble`.
- `WebAudioPlayer` — `IAudioPlayer`; plays PCM, drives visemes in sync,
  mute support.
- `ConsoleTelemetry` — `IConversationTelemetry`.

### `TauriVoiceAdapter`

Owns the `assistant://voice_event` + `assistant://status` subscriptions
and routes them into the manager (wake/vad/stt/tts).

### `BrainClaudeCode` (implements `IClaudeCode`)

Routes turns + cancels to the brain via the `brain_send_turn` /
`brain_cancel_turn` Tauri commands. See `BrainClaudeCode.ts`.

### `eventBus.ts`

`IEventBus` + `TauriEventBus` (wraps `@tauri-apps/api/event.listen`) +
`FakeEventBus` (tests). **The production bus implements `_attach`** (Phase 6
fix) — without it adapters never receive payloads.

### `dialogueLayer.ts`

Streaming `[SPEAK]…[/SPEAK]` extractor, mirrors `brain/dialogue.py`
byte-for-byte (used for offline/debug modes; the brain is authoritative).

## File inventory

```
index.ts                  — public re-exports
types.ts                  — states, events, ConversationConfig, DEFAULT_CONVERSATION_CONFIG
interfaces.ts             — IWakeWord/ISpeechRecognizer/IClaudeCode/ITTS/IAudioPlayer/etc.
ConversationManager.ts    — orchestrator
ConversationManager.test.ts
ConversationStateMachine.ts  — FSM
ConversationStateMachine.test.ts
sessionManager.ts            — Phase 6 continuous-conversation session
sessionManager.test.ts
adapters.ts                 — AnimationAdapter/SpeechBubbleAdapter/WebAudioPlayer/ConsoleTelemetry
eventBus.ts                 — IEventBus + TauriEventBus + FakeEventBus
eventBus.test.ts
TauriVoiceAdapter.ts        — voice event → manager
TauriVoiceAdapter.test.ts
BrainClaudeCode.ts          — IClaudeCode over brain IPC
BrainClaudeCode.test.ts
dialogueLayer.ts            — [SPEAK] extractor
dialogueLayer.test.ts
mappers.test.ts             — state mapping tests
ttsPipeline.test.ts         — TTS pipeline tests
visemeSync.test.ts          — viseme scheduling tests
debug/DebugOverlay.tsx      — dev overlay
```

## Data structures / types

- `ConversationState` — the 10 real states + future ones (see above).
- `ConversationEvent` — discriminated union of manager events
  (state_changed, wake_detected, transcript_partial/final, tts_*,
  interrupted, turn_ended, session_expired, error, …).
- `ConversationConfig` / `DEFAULT_CONVERSATION_CONFIG` — `wakePhrase`,
  `silenceTimeoutMs` (2000), `thinkingCapMs` (20000), `bubbleMaxChars`,
  `ttsTimeoutMs`, `personalityHints`, `sessionTimeoutMs` (480000),
  `debugOverlay`.

## Dependencies

- **Depends on**: `@tauri-apps/api` (invoke/listen), `../companion`
  (SceneRoot, lipSync), `../companion/types` (CompanionState).
- **Depended on by**: `App.tsx` (constructs + wires), the renderer's
  SceneRoot via adapters.
- **External deps**: `zustand` (state in companion), React.

## Invariants & gotchas

- **The ConversationManager is the single source of truth for conversation
  state**; the renderer is driven ONLY through the animation/bubble
  adapters. No parallel `App.tsx → SceneRoot.setState()` path (regression
  test `App.test.ts`).
- **`onFinalTranscript`/`onPartialTranscript` only fire in
  Listening/Interrupted** — otherwise they're dropped (stale-turn guard).
- **`onVadSpeech` in Idle auto-wakes only when `session.isActive`**
  (Phase 6). No active session → wake phrase required.
- **Self-speech suppression (ADR-031)**: while the assistant is speaking
  and for `selfSpeechSuppressionMs` (3000) after it stops, VAD auto-wake
  and STT transcripts are ignored — the mic hears the assistant's own TTS
  (passive capture has no AEC), and without this window the assistant
  transcribes its own words and re-responds to them in an endless echo
  loop. A real barge-in (`interrupt()`) clears the window.
- **`silenceTimeoutMs` and `thinkingCapMs` are tuned for the real bridge
  cadence + cold LLM** — do not tighten them without re-measuring (700/2000
  caused mid-utterance turn opens + dropped TTS).
- **The 5 s `brain_hello` heartbeat appears in brain logs as connect/
  disconnect pairs** — normal.
- **`TauriEventBus` requires `_attach`** — the adapters call
  `_attach(handler)`; the production bus must expose it or events are
  silently dropped (Phase 6 regression).
- **`interrupt()` must not be confused with a turn error**: barge-in is a
  clean Interrupted→Listening; errors go to Error state.
- **`__test__setClaudeCode` is the integration seam** for late-bound
  BrainClaudeCode wiring (App.tsx calls it after the bus resolves).

## Common tasks

1. **Add a conversation state**: add to `ConversationState`, the
   `TRANSITIONS` matrix, `mapToRendererState` + `mapToIdleStateHint` in
   `types.ts`, and any `onStateChanged` side effects.
2. **Change continuous-session timeout**: `sessionTimeoutMs` in the
   manifest `conversation` block (and `DEFAULT_CONVERSATION_CONFIG`).
3. **Add a TTS pipeline step**: extend `onTtsStart/Audio/End` + the
   WebAudioPlayer; keep the one-TtsStart/one-TtsEnd invariant.
4. **Wire a new voice event**: add it to `TauriVoiceAdapter`'s `VoiceEvent`
   union + the manager entry point; mirror in Rust `VoiceEvent` + brain
   `types.py`.

## Testing

```bash
cd apps/shell && npx vitest run src/conversation/
```

Covers the FSM, manager integration, session manager, adapters, event bus,
dialogue layer, TTS pipeline, viseme sync. Not covered: real WebAudio
output, real brain IPC round-trips.

## Cross-references

[shell parent](../../README.md) · [Root README](../../../../README.md) ·
[System architecture](../../../../ARCHITECTURE.md) ·
[companion](../companion/README.md) · [brain IPC](../../../brain/src/assistant/ipc/README.md) ·
[brain core](../../../brain/src/assistant/brain/README.md)
