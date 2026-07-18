# Brain Wake (`apps/brain/src/assistant/wake`)

## Purpose

The wake-word detection boundary. Defines the `WakeWordDetector` Protocol,
the production `OpenWakeWordDetector` (openWakeWord ONNX, runs in the
brain on forwarded PCM per ADR-018), and `NullWakeWordDetector` (no-op
fallback when the model/package is missing). Also exposes
`decode_audio_frame`.

It does NOT: capture audio, or run the lenient wake *matcher* that operates
on WhisperKit transcripts — that matcher lives in the Swift bridge
(`WakeWord.swift`). The brain detector runs on raw PCM.

## Public interface

- `class WakeWordDetector(Protocol)` — `name: str`,
  `process_frame(samples: list[float]) -> list[WakeWord]`,
  `reset()`, `async warmup()`.
- `OpenWakeWordDetector(models: list[str])` — production; loads openWakeWord
  ONNX models (e.g. `["hey_jarvis"]`), runs per-frame inference, emits
  `WakeWord` matches.
- `NullWakeWordDetector()` — returns no matches, always "ready".
- `decode_audio_frame(samples_b64: str, sample_rate_hz: int) -> list[float]`
  — base64 little-endian float32 mono PCM → float list.

## File inventory

```
__init__.py    — re-exports the detectors + decode helper
detector.py    — WakeWordDetector Protocol + OpenWakeWordDetector + NullWakeWordDetector + decode_audio_frame
```

## Data structures / types

- `WakeWord` — from `brain.types`: `word`, `confidence`, `model_id`.
- Detector impls hold model state; no shared mutable state (the wake
  *service* singleton lives in `voice/orchestrator.py`).

## Dependencies

- **Depends on**: `brain.types` (WakeWord), `numpy`, `onnxruntime`
  (transitive), `openwakeword` (lazy).
- **Depended on by**: `voice/orchestrator.py` (`configure_wake_word`,
  `_handle_audio_frame`).
- **External deps**: `openwakeword>=0.6.0`.

## Invariants & gotchas

- **`process_frame` must be non-blocking** — it runs inside the asyncio
  loop on the audio path. Inference is small (per-window) but if it grows,
  move it to a thread (`asyncio.to_thread`).
- **Detector state is per-process**; `reset()` must be called after a
  match/turn (the voice orchestrator's `reset_wake_state` does).
- **This is the PCM-based detector** (ADR-018). The shell reacts to the
  bridge's `wake_word` events, not these — a change here affects only the
  brain-side path unless the bridge is updated too.
- **Future migration contract** (from the module docstring): a Swift/Core ML
  implementation can slot in by implementing the same Protocol, reading the
  same `AudioFrame` stream, emitting the same `WakeWord` event — leaving
  everything else untouched.

## Common tasks

1. **Add a wake model**: add the id to `settings.voice.wake_word_models`
   and install the model weights (installer).
2. **Tune detection**: adjust the detector's frame window / threshold in
   `detector.py`; re-run `tests/test_wake.py`.
3. **Port to Swift/Core ML**: implement `WakeWordDetector` in Swift, emit
   `WakeWord` events on the same publisher path; keep the Protocol + IPC
   contract intact.

## Testing

```bash
cd apps/brain && uv run --quiet python -m pytest -q tests/test_wake.py
```

Covers `decode_audio_frame` round-trip and detector behaviour with a fake
detector. Not covered: real openWakeWord inference on mic audio.

## Cross-references

[brain README](../../../README.md) · [voice](../voice/README.md) ·
[ipc](../ipc/README.md) · [audio-bridge](../../../../../apps/audio-bridge/README.md)
