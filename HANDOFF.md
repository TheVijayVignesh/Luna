# Phase 5.5 Handoff — Voice Input End-to-End (in progress)

This document is a complete handoff for the next chat session. Read it fully
before touching anything. It covers: the project, the current phase, what is
done, what is broken, the exact current state, and how to continue.

---

## 1. The project

**Assistant** — a local-first macOS Apple Silicon desktop companion. A
floating VRM avatar that lives on the desktop, listens for a wake word,
understands speech, reasons, speaks back, and (eventually) uses tools/MCP.

Process topology (three long-lived processes + one renderer):

- **Tauri 2 Shell** (Rust + WKWebView) — the window, the three.js/three-vrm
  renderer (holographic shader, idle VRMA animation library, speech bubble,
  state-driven glow), the tray icon.
- **Python Brain** (single asyncio process) — owns the reasoning runtime
  (PydanticAI + MiniMax-M3), memory (SQLite + LanceDB), MCP registry, TTS
  (Kokoro), and the IPC server.
- **Swift Audio Bridge** (long-lived sidecar) — passive mic capture
  (AVAudioEngine input tap; no VoiceProcessingIO — ADR-028), Silero VAD,
  WhisperKit streaming STT. Connects to the brain as a *client*.

Canonical docs (all in `docs/`): `ARCHITECTURE.md`, `BRAIN_RUNTIME.md`,
`CONVERSATION.md`, `DECISIONS.md` (ADRs), `ROADMAP.md`, `PERFORMANCE.md`.

---

## 2. Phase 5.5 — what is DONE (completed & verified)

The provider-independent **Brain Runtime** replaces Claude Code:

- `AgentBackend` Protocol (unchanged) + `PydanticAgentBackend`
  (`apps/brain/src/assistant/brain/pydantic_backend.py`) using PydanticAI.
  Provider = OpenAI-compatible client → MiniMax-M3 (`settings.llm`).
  `get_backend()` returns it. The retired `ClaudeCodeBackend` stays for
  reference only.
- **Streaming TTS**: `StreamingTtsRunner` synthesizes each sentence the moment
  it closes (one `TtsStart`/`TtsEnd` per turn). Speech begins before the model
  finishes generating (warm ~2 s to first audio).
- **Lip sync**: Kokoro phonemes → ARKit viseme indices per ~20 ms, carried on
  `TtsAudio.visemes`. The renderer's `WebAudioPlayer` schedules them; the
  avatar mouth is driven by real phonemes (`AvatarController`).
- **Barge-in**: shell stops local audio instantly + sends `InterruptMsg` via
  `brain_cancel_turn` → orchestrator cancels the stream + TTS worker.
- **Shell→brain turns fixed**: `brain_send_turn` Rust command → `UserTurnMsg`
  → brain. (The legacy `assistant://user_turn` event path was dead code.)
- **Rust `VoiceEvent`** now forwards `tts_start`/`tts_audio`/`tts_end` to the
  WebView (they were silently dropped before).
- **Kokoro path fix**: the service resolves the model from
  `~/Library/Application Support/assistant/models` (previously fell back to a
  stub tone).
- 130 brain tests + 213 shell tests pass; `cargo check` + `tsc` + `vite build`
  clean.

Docs for this: `docs/BRAIN_RUNTIME.md`, `docs/DECISIONS.md` (ADR-026/027),
`docs/ROADMAP.md` (Phase 5.5 marked ✅), `docs/ARCHITECTURE.md`.

**A text turn works end-to-end** (verified): `python -m assistant` → send a
`UserTurnMsg` over `/tmp/assistant.sock` → streamed `speak_delta` +
`tts_start/tts_audio/tts_end` with visemes.

---

## 3. The current work — VOICE INPUT (in progress)

Goal: the user speaks "hey assistant, <question>" into the mic → the companion
wakes → transcribes → reasons → speaks back with lip sync + speech bubble +
barge-in.

### Voice chain

```
Mic (MacBook or iPhone via Continuity)
  → Swift Audio Bridge: AVAudioEngine passive tap (no VPIO) → 16 kHz mono frames
  → Silero VAD (Core ML) → speech start/end
  → WhisperKit STT (tiny.en, ~0.7 s for 3 s audio once warm)
  → Wake-word matcher on partials AND the final transcript
  → brain (audio socket) → publisher → main socket → Rust voice consumer
  → WebView `assistant://voice_event` → ConversationManager → turn
```

### IPC wiring (the part that was broken and is now fixed)

- The **brain is the single server** on BOTH sockets:
  - `/tmp/assistant.sock` — Tauri shell (subscribe=True, receives broadcasts).
  - `/tmp/assistant-audio.sock` — audio bridge (subscribe=False, send-only).
  The pre-5.5 design had both sides as *clients*; the audio socket had no
  server. Now `__main__.py` runs two `run_server()` calls (see
  `assistant/ipc/server.py`, `run_server(..., subscribe=...)`).
- The **Swift bridge connects to the brain as a client** and pushes
  `AudioFrame`, `VadState`, `SttPartial`, `SttFinal`, `WakeWord` payloads.
- The brain's `_handle_connection(subscribe=False)` does NOT write replies
  (the bridge never reads; writing replies would stall the socket).

### Audio bridge fixes already made (all in `apps/audio-bridge/Sources/AudioBridge/`)

1. **`AudioEngine.swift`**:
   - Voice processing (VPIO) is **off by default** — the bridge captures
     via a passive input tap so macOS never enters voice-call mode and
     never ducks other apps' audio (ADR-028). `--voice-processing` opts in.
   - `prepare()` installs the tap THEN `engine.prepare()` (when VPIO is
     opted into, it must be enabled before the tap — a tap installed first
     is invalidated).
   - Manual downmix of the multi-channel tap (any channel count → mono) +
     linear resample 48k→16k + accumulate into 320-sample (20 ms) frames.
     The old `AVAudioConverter` produced zeros on the multi-channel formats.
   - Fixed `AudioFramePayload` crash: `Data(count:)` not `Data(capacity:)`
     (the latter exposes 0 bytes to `withUnsafeMutableBytes` → assert).
   - **6× input gain + tanh soft-clip** (the MacBook mic is genuinely
     low-gain: raw speech peaks ~2–8 % of full scale; the system input meter
     sat at 1/15 bars).
   - **High-pass filter (~120 Hz)** to remove the mic's mains-hum coupling
     that was swamping the speech band (Silero scored 0.11 on the un-filtered
     audio).
   - **Pre-roll (~1.2 s)**: the last 1.2 s of audio is always kept and
     prepended to the utterance on VAD speech-start. Without it, WhisperKit
     garbles the leading wake phrase ("hey assistant" → "here's a student").
   - System input volume was raised 50 % → 90 % via CoreAudio.
2. **`IPC.swift`**: rewrote `BridgeClient` from `Network.NWConnection` to a
   **raw POSIX socket** (`socket/connect/write`). NWConnection silently failed
   to deliver to the Python asyncio server; the raw socket matches the working
   test harness. Reconnects with backoff.
3. **`AudioBridgeMain.swift`**: utterance buffer accumulates EVERY frame while
   the VAD is in a speech state (the old code only appended on the sparse ~1/s
   `.speech` HUD transitions → buffer held only ~60 ms). Partials every ~1 s
   (trailing 6 s); final on speech-end. `stripWakePhrase` handles WhisperKit's
   loose renderings ("here's the assistant" → strips it).
4. **`WakeWord.swift`**: lenient matcher — matches the phrase, or the core word
   ("assistant"/any "assist*" variant ≥4 chars) within the first 4 words. Runs
   on partials AND the final transcript (the final is where "Assistant" is
   reliably recognized).
5. **`STT.swift`**: added error/result logging (diagnosable).

### Brain-side logging fix

`assistant/logging.py` previously wrote structlog ONLY to stderr (the
`brain.jsonl` file mirror was dead because structlog bypassed the stdlib
loggers). Now structlog routes through stdlib → BOTH stderr and
`~/.assistant/logs/brain.jsonl`. Voice events (`assistant.voice.vad`, `.stt.*`,
`.wake_word`) are logged at INFO. The publisher logs the subscriber count.

---

## 4. The CURRENT BLOCKING ISSUE — voice input end-to-end

**Verified working (as of the last successful runs):**
- Bridge → brain → main socket: a probe on `/tmp/assistant.sock` received
  `vad_state` and `stt_partial` events.
- WhisperKit transcribes the user's speech: "Hey Assistant, what's the
  weather?"; the wake matcher fires ("hey assistant" appears in
  `brain.jsonl`); the STT final arrives as "what is the weather" (stripped).
- The brain accepts the bridge (`audio_peer.connected`).

**What was NOT confirmed before context ended:** the full wake → turn →
TTS-response loop reaching the avatar. The last several attempts were blocked
by **input device problems**, not code:

- The **iPhone Continuity mic** drops when the iPhone sleeps / Continuity
  times out; the system **default input device reverts** to the MacBook mic
  (and vice-versa). ADR-029 (device-following) now handles this: the bridge
  watches `kAudioHardwarePropertyDefaultInputDevice` and reconnects
  automatically — no restart or manual re-set.
- The bridge must be launched **detached** (`nohup … & disown`) — a `wait`
  in a bash tool command that times out kills the whole process group,
  including the bridge (this happened twice and looked like a code bug).

**Current live state right now:**
- The app is running (1 shell + 1 brain + 1 bridge), fresh boot from ~08:12.
- The system default input is set to **Vijay's iPhone Microphone** (device
  id 99 at this moment) — this was done at the end of the session.
- The running bridge is still on the **MacBook mic** (it must be restarted to
  pick up the iPhone mic).
- `~/.assistant/logs/brain.jsonl` and `~/.assistant/logs/audio-bridge.log`
  are fresh and now capture everything.

**Next step (when the user is ready to test):**
1. Restart the bridge so it uses the iPhone mic:
   `pkill -f assistant-audio-bridge; sleep 1; nohup ./apps/audio-bridge/.build/debug/assistant-audio-bridge --model tiny.en --audio-socket /tmp/assistant-audio.sock --wake-phrases "hey assistant" >> ~/.assistant/logs/audio-bridge.log 2>&1 & disown`
2. Confirm the bridge log shows `device=Vijay’s iPhone Microphone` and
   non-zero `rms`/`raw_peak`.
3. Start a long probe: `nohup python3 /var/folders/9n/1s_b39b50yv1pdkgy1fvll800000gn/T/opencode/probe.py /tmp/assistant.sock 180 > /tmp/probe.log 2>&1 & disown`
4. Ask the user to say "hey assistant, what's the weather".
5. Check `~/.assistant/logs/brain.jsonl` for `wake_word` + `stt.final`, and
   the probe log for the events crossing to the main socket.

---

## 5. Useful tooling & commands

- Build the bridge: `cd apps/audio-bridge && swift build` (binary at
  `.build/debug/assistant-audio-bridge`).
- Bridge selftest (transcribes a raw f32 16 kHz mono file, prints timing +
  wake match): `./.build/debug/assistant-audio-bridge --selftest /tmp/foo.raw`
- Capture mic audio for offline analysis: `--dump-audio /tmp/mic.raw`.
- List/set default input device: `/tmp/audio_devices` and
  `/tmp/set_default_input` (small Swift tools; device IDs change, edit the
  hardcoded id). The iPhone Continuity mic UID is
  `D3241AA3-9792-4945-B693-6FE700000003`.
- Probe the main socket for events:
  `/var/folders/9n/1s_b39b50yv1pdkgy1fvll800000gn/T/opencode/probe.py <sock> <secs>`
- Manual audio→main fan-out test:
  `/var/folders/9n/1s_b39b50yv1pdkgy1fvll800000gn/T/opencode/audio_fanout_test.py /tmp/assistant.sock /tmp/assistant-audio.sock`
- Brain tests: `cd apps/brain && uv run --quiet python -m pytest -q`
- Shell tests: `cd apps/shell && npx vitest run`; Rust check:
  `cd apps/shell/src-tauri && cargo check`
- Launch the full app: `cd apps/shell && npm run tauri dev` (the brain
  auto-spawns the bridge via `_spawn_audio_bridge` in
  `apps/brain/src/assistant/__main__.py`; binary path resolution walks up to
  the repo root or uses `ASSISTANT_AUDIO_BRIDGE`).

### Critical gotchas

- **Never `wait` on a background bridge/probe in a bash tool call** — a tool
  timeout kills the whole process group. Always `nohup … & disown` and return
  immediately.
- The iPhone Continuity mic disappears/drops when the iPhone sleeps or leaves
  Bluetooth/Wi-Fi range. The bridge now follows the default input device
  automatically (ADR-029) — device loss is detected, capture pauses, and it
  reconnects when macOS re-nominates a default.
- WhisperKit `tiny.en` model load is ~8 s one-time; steady-state transcribe is
  ~0.7 s for ~3 s audio. `base.en` is too slow (~36 s). The pre-roll is what
  makes tiny.en recognize "assistant".
- If the avatar window is invisible, it may be positioned off-screen or the
  app window state is odd — relaunch the app cleanly (kill all three
  processes, remove both `/tmp/assistant*.sock`, `npm run tauri dev`).

---

## 6. End goal after the issue is fixed

The user says "hey assistant, <anything>" into the mic and the companion
responds fully:

1. **Wake**: the avatar's stand glows cyan; it reacts and listens.
2. **Thinking**: purple glow.
3. **Speaking**: golden glow; Kokoro voice through the speakers; the speech
   bubble streams the text live; the mouth lip-syncs from the phoneme stream;
   speech begins before generation completes (streaming TTS).
4. **Idle**: fades back to calm idle animation.
5. **Barge-in**: interrupting mid-sentence stops it instantly.

Verification criteria (from the phase spec):
- The project builds (brain imports, `tsc`, `vite build`, `cargo check`).
- The app launches; the avatar is visible.
- Runtime behaviour verified: voice wake → turn → streaming TTS → lip sync →
  speech bubble → barge-in.
- Automated tests green (currently 130 brain + 213 shell).

---

## 7. Notes on code locations you'll touch next

- Swift bridge: `apps/audio-bridge/Sources/AudioBridge/`
  (`AudioBridgeMain.swift` = the orchestrator/frame loop; `AudioEngine.swift` =
  capture/downmix/gain/high-pass; `STT.swift`; `VAD.swift`/`SileroVAD.swift`;
  `WakeWord.swift`; `IPC.swift` = raw-socket client).
- Brain: `apps/brain/src/assistant/`
  - `__main__.py` (both-socket server + bridge spawn),
  - `ipc/server.py` (`_handle_connection` subscribe flag, no-reply for audio),
  - `ipc/publisher.py` (fan-out),
  - `voice/orchestrator.py` (audio-message → publisher),
  - `brain/orchestrator.py` (turn pipeline, streaming TTS, dialogue layer),
  - `brain/pydantic_backend.py` (PydanticAI), `tts/service.py` (Kokoro +
    visemes + StreamingTtsRunner), `config.py` (`[llm]` block).
- Shell: `apps/shell/src/conversation/`
  (`TauriVoiceAdapter.ts` routes voice events → manager; `ConversationManager.ts`
  FSM; `BrainClaudeCode.ts` = `IClaudeCode` via `brain_send_turn`/`brain_cancel_turn`).
- Rust: `apps/shell/src-tauri/src/` (`ipc.rs` = `VoiceEvent` incl. tts_* +
  forward; `commands.rs` = `brain_send_turn`/`brain_cancel_turn`).

The `~/.assistant/config.toml` holds the MiniMax API key + `[llm]` block
(gitignored; also `ASSISTANT_LLM_API_KEY`). Do not log keys.
