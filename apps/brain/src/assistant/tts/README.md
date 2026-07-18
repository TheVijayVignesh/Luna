# Brain TTS (`apps/brain/src/assistant/tts`)

## Purpose

Text-to-speech: Kokoro-82M synthesis behind a `TtsService` protocol, the
streaming runner that synthesises sentences the moment they close (one
`TtsStart`/`TtsEnd` per turn), the dispatcher that publishes frames, and
the loudness DSP (`LUFS normalize + true-peak limiter`) that makes the
output broadcast-loud without distortion. Also computes the per-20 ms
ARKit viseme stream that drives lip sync.

It does NOT: capture or play audio (the shell's WebAudioPlayer plays the
published frames), or decide what text to speak (the orchestrator's
dialogue layer does).

## Public interface

### `service.py`

- `TtsService` — Protocol: `name`, `is_ready()`, `list_voices()`,
  `synthesize(text, *, voice, speed) -> TtsSynthesis`.
- `TtsFrame` — dataclass: `samples: list[float]`, `sample_rate_hz`,
  `phoneme_ids`, `visemes` (one ARKit index per ~20 ms), `flush`.
- `TtsSynthesis` — dataclass wrapping `frames: list[TtsFrame]`; iterable.
- `KokoroTtsService(*, model_path=None, voices_path=None,
  default_voice="af_heart")` — production. Resolves model from
  `KOKORO_MODEL_DIR` env, then `MODELS_DIR`, then `MODELS_DIR_MACOS`
  (`~/Library/Application Support/assistant/models`). `synthesize`
  materialises Kokoro's async `create_stream`; runs its own event loop so
  it's callable from `asyncio.to_thread`.
- `StubTtsService()` — 500 ms sine tone, distinct frequency per word
  count (tests / no model).
- `TtsDispatcher(publisher, voice, speed, generation_id_factory)` —
  `async publish(run_id, synthesis)` → `TtsStart` + N×`TtsAudio` +
  `TtsEnd`; loudness-normalizes the whole sentence first.
- `StreamingTtsRunner(publisher, tts_service, voice, speed,
  generation_id_factory)` — `start()`, `enqueue_sentence(text)`,
  `async flush()`, `async cancel()`, `is_active`. Synthesises each
  sentence in a thread, publishes frames immediately.

### `dsp.py`

- `loudness_normalize(samples, sample_rate, *, target_lufs=-14.0,
  ceiling_db=-1.0) -> list[float]` — measure LUFS (pyloudnorm), apply a
  linear gain to the target, then a lookahead true-peak limiter.
- `normalize_synthesis(frames, *, target_lufs=-14.0, ceiling_db=-1.0)`
  — normalize a whole sentence (concatenate → measure once → re-slice),
  preserving `visemes`/`flush`.
- `measure_lufs(samples, sample_rate) -> float` (diagnostic).
- Constants: `TARGET_LUFS = -14.0`, `CEILING_DB = -1.0`.

## File inventory

```
__init__.py    — re-exports TtsService, KokoroTtsService, StubTtsService,
                 TtsDispatcher, StreamingTtsRunner, TtsFrame, TtsSynthesis
service.py     — TtsService protocol, Kokoro/Stub services, dispatcher,
                 streaming runner, phoneme→viseme mapping, packer
dsp.py         — loudness DSP (pyloudnorm + scipy lookahead limiter)
```

## Data structures / types

- `TtsFrame` / `TtsSynthesis` — see above.
- `TtsStart` / `TtsAudio` / `TtsEnd` — IPC messages in `brain/types.py`;
  `TtsAudio` carries `samples_b64` (little-endian float32 mono) +
  `visemes`.

## Dependencies

- **Depends on**: `brain.types` (TtsStart/TtsAudio/TtsEnd, Message),
  `ipc.publisher` (via the dispatcher/runner), `kokoro_onnx` (lazy),
  `numpy`, `scipy`, `pyloudnorm`.
- **Depended on by**: `brain.orchestrator` (constructs `StreamingTtsRunner`
  per turn, `KokoroTtsService` at boot), `assistant.__main__`.
- **External deps**: `kokoro-onnx>=0.4.0`, `pyloudnorm>=0.2.0`, `numpy`,
  `scipy` (transitive).

## Invariants & gotchas

- **ONE `TtsStart` + ONE `TtsEnd` per turn** — the streaming contract the
  shell's session invariant depends on. `StreamingTtsRunner` emits start
  on the first sentence and end on flush/cancel.
- **Loudness DSP runs on the whole sentence, not per frame** — per-frame
  normalization would pump loudness between frames.
- **Naive gain is forbidden** — raw Kokoro is ~-22 LUFS; the DSP is the
  only place level is fixed (naive multiply clips/distorts; measured 75%
  THD). See `docs/BRAIN_RUNTIME.md`.
- **`KokoroTtsService.synthesize` runs its own event loop** — call it via
  `asyncio.to_thread` (the runner does). Calling `asyncio.run` from inside
  a running loop raises.
- **The viseme timeline is computed from phonemes aligned linearly across
  the whole sentence** (`_viseme_timeline`) — frame sample counts must not
  change after visemes are attached.
- **`_b64_from_float32` is a pure bit-exact packer** (Phase 6) — do NOT
  add gain there; normalize via `normalize_synthesis` upstream.
- **Model-not-found is loud**: `KokoroTtsService` raises `FileNotFoundError`
  with the expected paths; the runner catches it and falls back to
  `StubTtsService`.
- **Near-silent frames pass through at unity gain** in the DSP (never
  amplify noise floor).

## Common tasks

1. **Change the voice**: `settings.voice.tts_voice` (e.g. `af_heart`,
   `af_nova`, `am_adam`). `list_voices()` shows what's available.
2. **Tune loudness**: `dsp.py` `TARGET_LUFS`/`CEILING_DB`; re-run
   `tests/test_dsp.py` (peak + THD assertions).
3. **Add a new TTS backend**: implement `TtsService`, construct it in
   `__main__.py` in place of `KokoroTtsService`. The runner/dispatcher/
   DSP are backend-agnostic.
4. **Change speech pacing**: `settings.voice.tts_speed`; or sentence
   segmentation in `orchestrator._segment_sentences`.

## Testing

```bash
cd apps/brain && uv run --quiet python -m pytest -q tests/test_tts.py \
  tests/test_streaming_tts.py tests/test_dsp.py
```

Covers dispatcher ordering/flush/cancel, streaming-runner session contract
+ visemes, DSP loudness (peak, THD, near-silence, short-buffer padding).
Not covered: real Kokoro output in most tests (StubTtsService), acoustic
quality of the trained voice.

## Cross-references

[brain README](../../../README.md) · [System architecture](../../../../../ARCHITECTURE.md) ·
[brain core](../brain/README.md) · [voice system docs](../../../../../docs/VOICE_SYSTEM.md)
