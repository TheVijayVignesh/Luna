# Swift Audio Bridge (`apps/audio-bridge`)

## Purpose

The long-lived macOS audio sidecar. Captures mic audio via a **passive
AVAudioEngine input tap** (no VoiceProcessingIO — see "Voice processing"
below) that **always follows the macOS default input device** (see
"Default-input-device following" below), runs Silero VAD, streams
WhisperKit STT, and matches the wake phrase on transcripts. It connects
to the Python brain as a **client** on `/tmp/assistant-audio.sock` and
pushes `AudioFrame`/`VadState`/`SttPartial`/`SttFinal`/`WakeWord`
payloads. It never reads replies.

It does NOT: reason, run openWakeWord (the brain does on forwarded PCM),
play TTS (the shell's WebAudioPlayer does), or own the shell window.

## Public interface

CLI (Swift ArgumentParser; entry `AudioBridgeMain`):

```
assistant-audio-bridge \
  --model tiny.en \
  --audio-socket /tmp/assistant-audio.sock \
  --wake-phrases "hey assistant"
```

Flags: `--model` (tiny.en | base.en | small.en), `--audio-socket`,
`--wake-phrases` (comma-separated), `--no-partials`, `--voice-processing`
(**opt-in**, off by default — see below), `--dump-audio <path>` (write raw
f32 16 kHz mono), `--selftest <raw-file>` (transcribe a file + print
timing + wake match).

The bridge is spawned by the brain (`__main__._spawn_audio_bridge`); it
reconnects with exponential backoff if the brain isn't bound yet.

## Default-input-device following (ADR-029)

`AVAudioEngine` binds its input node to the system's *default input device*
at engine start and does **not** follow later changes — if the user changes
the input in System Settings, or the current mic disappears (Continuity mic
sleeps, Bluetooth/USB unplugged), the engine would keep the stale device
and deliver silence/zeros. The bridge therefore observes the
platform-native **`kAudioHardwarePropertyDefaultInputDevice`** change
notification on `kAudioObjectSystemObject`
(`AudioObjectAddPropertyListenerBlock` — event-based, no polling) plus the
**`kAudioHardwarePropertyDevices`** connect/disconnect change, and whenever
the default input differs from the device the engine is bound to, it:

1. **Gracefully stops** the current capture session (`engine.stop()`).
2. If macOS currently has **no default input** (the only mic was
   unplugged): pauses and waits — the next device event retries
   automatically.
3. **Rebuilds the capture graph** against a fresh `AVAudioEngine` (a new
   engine always resolves the current default at start), re-applying the
   opt-in VPIO config.
4. **Resumes** capture on the new device and logs the transition.

The `frames` `AsyncStream` is untouched by a switch — the consumer, VAD
state, wake-word detection, STT, and the Brain Runtime all keep running
with no restart and no manual intervention. Device names are never
hardcoded; everything is derived from the system's current default.

## Input level is normalized automatically (self-healing mic)

macOS can leave the default input device **muted** or at **zero volume**
after a sleep/wake cycle or a device change — even when the device UID
doesn't change (so the device-following listener above doesn't fire). A
muted/zero mic is a *silent total failure* of the whole voice pipeline:
the tap delivers near-silence, WhisperKit transcribes garbage
("(speaking in foreign language)", "[INAUDIBLE]"), and the wake word
never fires — no process error, no log, no response.

`AudioEngine` therefore normalizes the active input's level:

- **On capture start** and **on every default-input-device change**:
  unmute the input and raise the volume to 0.9 if it is below 0.4.
- **A periodic watchdog** (every 10 s while capturing) re-checks, so a
  mute/zero that happens mid-run (e.g. sleep/wake without a device
  switch) self-heals within 10 s.
- A user-set volume ≥ 0.4 is respected — only the silent-mic state is
  corrected.

### Capture-stall watchdog (sleep/wake)

macOS **suspends `AVAudioEngine`'s input tap during sleep**. On wake the
engine can stay frozen — delivering zero frames forever — **without a
default-input-device-UID change**, so the ADR-029 device-following
listener never fires and nothing rebuilds the graph. The result is the
same silent deafness as a muted mic: no VAD, no STT, no wake word, no
response, no error.

The same 10 s watchdog therefore also detects a **stalled tap**: if the
engine is running but no frame has arrived in > 20 s, it tears down and
rebuilds the capture graph (the `rebuildGraph` path shared with the
device-change handler). This makes the bridge fully agnostic to
sleep/wake — the mic level AND the capture graph both self-heal.

## Voice processing is OFF by default (ADR-028)

`VoiceProcessingIO` (`setVoiceProcessingEnabled(true)`) is macOS's
**voice-call / communications mode**. In that mode the OS attenuates
("ducks") every other app's output — music, YouTube, browsers, games,
external speakers and Bluetooth alike — which is exactly what a
continuously-listening desktop assistant must NOT do. It should be a
*passive listener*, recording raw PCM like any recording app (the approach
Siri, ChatGPT Desktop, Raycast AI and Cursor Voice all take), and leave the
system's output routing untouched.

So the bridge now captures via a plain input tap by default:
- **No AGC** — the software chain's fixed 6× pre-gain + tanh soft-clip
  handles the low-gain MacBook mic (an adaptive AGC that normalizes
  ambient would destroy SNR, per the comment in `AudioEngine.swift`).
- **No NS** — the software ~120 Hz high-pass removes the dominant mains
  hum; Silero/WhisperKit tolerate the rest.
- **No AEC** — VPIO's AEC is ineffective in this configuration anyway: it
  needs the far-end signal rendered through the unit's output element as a
  reference, and the engine renders silence (TTS plays through the shell's
  WebAudioPlayer, not this engine), so the echo reference is silence and
  ~0 dB is cancelled (same documented mechanism as
  screenpipe/screenpipe#3938).

If you explicitly opt in with `--voice-processing`, the bridge keeps VPIO
(AEC/AGC/NS) **and** pins the macOS 14+ other-audio ducking configuration
to `enableAdvancedDucking: false, duckingLevel: .min` — the platform has
no "no ducking" mode, so the opt-in path is as unobtrusive as the OS
allows, but ducking is still inherent to it.

## File inventory (`Sources/AudioBridge/`)

```
AudioBridgeMain.swift   — orchestrator/frame loop: frames → VAD → STT → wake → IPC
AudioEngine.swift       — AVAudioEngine passive input tap, downmix, 48k→16k resample,
                          6× gain + tanh soft-clip, high-pass, 20 ms frames
IPC.swift               — BridgeClient: raw POSIX socket (connect/write), reconnect
                          backoff; payload structs (AudioFrame/VadState/…)
VAD.swift               — VAD protocol + hysteresis state machine
SileroVAD.swift         — Silero ONNX VAD via the bundled .mlmodelc
STT.swift               — WhisperKit streaming transcription
WakeWord.swift          — lenient wake matcher + stripWakePhrase
Resources/SileroVAD.mlmodelc — compiled Silero model
Tests/AudioBridgeTests/       — Swift tests
```

## Data structures / types

- `AudioFramePayload` — `{type: "audio_frame", samples_b64, sample_rate_hz,
  frame_index, stream_id, ts_ms}`. samples_b64 is base64 of little-endian
  Float32 mono, 16 kHz, 320 samples (20 ms).
- `VadStatePayload` — `{type: "vad_state", state, speech_prob, frame_index}`.
- `WakeWordPayload` — `{type: "wake_word", word, confidence, model_id}`.
- `SttPartialPayload` / `SttFinalPayload` — `{type, text, language,
  utterance_id, ...}`.
- `AudioMessage` — enum of the type strings.

## Dependencies

- **Depends on**: `AVFoundation`, `CoreML`, WhisperKit (Swift package),
  Silero ONNX, ArgumentParser.
- **Depended on by**: the Python brain (spawns + receives events), the
  shell (via the brain's publisher → voice events).
- **External deps**: `argmaxinc/WhisperKit`, the Silero mlmodelc, the
  WhisperKit model files (downloaded to `~/Library/Caches/...`).

## Invariants & gotchas

- **The bridge is a client, the brain is the server.** It connects to
  `/tmp/assistant-audio.sock` (which the brain binds). Pre-5.5 the audio
  socket had no server (both sides were clients) — do not revert.
- **Never wait() on a background bridge in a shell tool call** — a tool
  timeout kills the whole process group. Launch with `nohup … & disown`.
- **Do NOT re-enable VoiceProcessingIO by default.** `--voice-processing`
  is opt-in for people who accept system-wide ducking. If it is ever made
  a default again, that is an ADR-worthy regression of the passive-listener
  invariant.
- **The passive input tap format varies by device** (built-in mic array can
  be 1–3 ch, Continuity mic 1 ch, VPIO was 5+ ch) — `AudioEngine` downmixes
  any channel count and resamples 48 k→16 k manually (`AVAudioConverter`
  produces zeros on the multi-channel formats).
- **`Data(count:)` not `Data(capacity:)`** in `AudioFramePayload` —
  capacity exposes 0 bytes to `withUnsafeMutableBytes` → runtime assert.
- **6× input gain + tanh soft-clip + ~120 Hz high-pass** compensate the
  low-gain MacBook mic and remove mains hum (Silero scored 0.11 on
  unfiltered audio). These are calibrated to the MacBook mic; re-check
  when the input device changes.
- **Pre-roll (~1.2 s)**: the last 1.2 s is prepended on speech start so
  WhisperKit doesn't garble the leading wake phrase.
- **Wake matcher runs on partials AND the final transcript** (the final is
  where "Assistant" is reliably recognized); `stripWakePhrase` cleans the
  final so the turn is just the request.
- **Partials emit every ~1 s** (trailing 6 s) — the shell's silence timer
  must exceed this cadence.
- **The iPhone Continuity mic drops when the phone sleeps** and the system
  default input reverts. The device-following (ADR-029) detects the revert
  and reconnects automatically — no restart and no manual re-set needed. If
  a mic is re-selected in System Settings, the bridge follows immediately.

## Common tasks

1. **Change the STT model**: `--model base.en` (slower; ~36 s steady).
   tiny.en is the default (~0.7 s / 3 s audio).
2. **Add a wake phrase**: `--wake-phrases "hey assistant,ok computer"` and
   update `settings.voice.wake_word` (the brain passes it when spawning).
3. **Tune capture**: `AudioEngine.swift` gain / high-pass / frame size.
4. **Add an audio payload type**: extend `IPC.swift` payload structs +
   the brain's `Message` union + `brain_handle_audio_message`.

## Testing

```bash
cd apps/audio-bridge && swift build
./.build/debug/assistant-audio-bridge --selftest /tmp/foo.raw   # transcribe + wake match
./.build/debug/assistant-audio-bridge --dump-audio /tmp/mic.raw # capture mic for offline analysis
```

Swift unit tests live in `Tests/AudioBridgeTests/` (`swift test`). Not
covered: real WhisperKit accuracy, real device behaviour (manual mic
verification required).

## Cross-references

[Root README](../../README.md) · [System architecture](../../ARCHITECTURE.md) ·
[brain voice](../../apps/brain/src/assistant/voice/README.md) ·
[brain ipc](../../apps/brain/src/assistant/ipc/README.md) ·
[brain wake](../../apps/brain/src/assistant/wake/README.md)
