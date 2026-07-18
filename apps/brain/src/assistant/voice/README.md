# Brain Voice (`apps/brain/src/assistant/voice`)

## Purpose

The brain-side half of the voice chain. Translates audio-bridge messages
(`VadState`, `WakeWord`, `SttPartial`, `SttFinal`, `AudioFrame`) into
events on the publisher bus, and runs the brain-side wake-word detector
(openWakeWord per ADR-018) on forwarded PCM.

It does NOT: capture audio (the Swift bridge), transcribe (WhisperKit in
the bridge), or run the wake matcher on STT partials (the bridge also does
that — both paths exist).

## Public interface

- `async configure_wake_word(models: list[str]) -> None` — build the
  wake detector (OpenWakeWordDetector), fall back to NullWakeWordDetector.
- `async brain_handle_audio_message(message: Message) -> Message` — the
  dispatch entry for audio events. `VadState`/`WakeWord`/`SttPartial`/
  `SttFinal` are logged + republished; `AudioFrame` is decoded and run
  through the wake detector; `Hello`/`Ping` get protocol replies;
  unknown → typed `Error`.
- `async run_audio_client(socket_path) -> None` — legacy client pump to
  the bridge (reconnects with backoff). **No longer used in production**
  (the brain is the server); kept for reference/tests.
- `reset_wake_state() -> None` — reset the detector + arming after a turn.

## File inventory

```
__init__.py        — package marker
orchestrator.py    — voice orchestrator, wake service singleton, audio msg dispatch
```

## Data structures / types

`_WakeService` — module-level singleton holding the `WakeWordDetector`,
a pending-audio buffer, and an armed flag. Uses `brain.types` messages
(`VadState`, `WakeWord`, `SttPartial`, `SttFinal`, `AudioFrame`).

## Dependencies

- **Depends on**: `ipc.publisher` (get_publisher), `ipc.protocol`,
  `wake` (`WakeWordDetector`, `OpenWakeWordDetector`,
  `NullWakeWordDetector`, `decode_audio_frame`), `brain.types`.
- **Depended on by**: `ipc.server._dispatch` (audio messages), `assistant.__main__`
  (`configure_wake_word` at boot).
- **External deps**: `openwakeword`, `onnxruntime`, `numpy`.

## Invariants & gotchas

- **`_WakeService` is a module-level singleton** — the documented exception
  to the "no globals" rule (shared between the IPC dispatch path and the
  (legacy) client path).
- **The wake detector runs on brain-side forwarded PCM** (ADR-018). The
  bridge ALSO runs a wake matcher on WhisperKit partials/finals — the
  shell's session reacts to the bridge's `wake_word` events, so changes
  here affect only the brain-side detection path.
- **Audio messages from the bridge are fire-and-forget**: `subscribe=False`
  peers get a Pong but never read it; don't rely on the reply being
  consumed.
- **`AudioFrame` decoding is float32 mono 16 kHz** (`decode_audio_frame`);
  the bridge guarantees this format (it resamples + downmixes).

## Common tasks

1. **Add a brain-side audio event**: handle the new message type in
   `brain_handle_audio_message`, publish it, and add the schema to
   `brain/types.py`.
2. **Swap the wake detector**: implement `WakeWordDetector` (see wake
   README) and construct it in `configure_wake_word`.
3. **Change wake sensitivity**: `settings.voice.wake_word_models` + the
   detector's window/threshold (in `wake/detector.py`).

## Testing

```bash
cd apps/brain && uv run --quiet python -m pytest -q tests/test_voice.py
```

Covers audio-message dispatch + wake detection on decoded frames with a
fake detector. Not covered: real openWakeWord inference, real bridge IPC.

## Cross-references

[brain README](../../../README.md) · [System architecture](../../../../../ARCHITECTURE.md) ·
[wake](../wake/README.md) · [ipc](../ipc/README.md) ·
[audio-bridge](../../../../../apps/audio-bridge/README.md)
