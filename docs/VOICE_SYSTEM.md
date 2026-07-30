# Voice system research — TTS engine selection (Phase 6)

Task: make the assistant's voice less mechanical and more expressive,
without sacrificing the project's hard constraints (free, reliable,
actively maintained, unlimited local use, low latency, streaming, lip-sync
phoneme access).

## Hard constraints (from the project)

| Constraint | Why |
|---|---|
| Free + unlimited local | The companion is local-first; no per-utterance cloud cost. |
| Streaming capable | `StreamingTtsRunner` synthesises per-sentence and must produce audio before the model finishes; first audio must stream. |
| Low latency | PERFORMANCE.md budgets <150 ms to first TTS audio, <300 ms p95. |
| Lip-sync phonemes | `TtsAudio.visemes` drives the avatar's mouth from real phonemes. The engine must expose phoneme/grapheme timing. |
| Apache/MIT license | Must not taint the project. |
| Apple Silicon | Runs on M-series via ONNX / Core ML / Metal. |

## Candidates evaluated (August 2026)

### 1. Kokoro-82M — **CURRENT** (via `kokoro-onnx`)

- **License**: Apache-2.0 (model + `kokoro`), MIT (`kokoro-onnx` wrapper).
- **Maintenance**: actively maintained — `kokoro-onnx` 0.5.0 released
  Jan 2026; `hexgrad/kokoro` 8.2k★, 71 commits.
- **Quality**: ranked at/near the top of the open-weight TTS Arena for
  its size class; strong naturalness + prosody for an 82M model.
- **Latency**: near/over real-time on Apple Silicon (ONNX), well inside
  the 150 ms first-audio budget once the model is loaded.
- **Streaming**: native `create_stream()` async generator.
- **Phonemes**: exposes the tokenizer (IPA via misaki) — already wired
  to ARKit viseme indices in this project.
- **Footprint**: ~300 MB (quantized ~80 MB).
- **Verdict**: fits every constraint; already integrated and tested.

### 2. Piper (`rhasspy/piper`)

- MIT. Fast, light, excellent latency.
- **ARCHIVED** (Oct 2025); development moved to `OHF-Voice/piper1-gpl`
  under a GPL fork. Archiving a dependency that also powers the audio
  bridge's sibling projects is a maintenance risk.
- No clean streaming API for the sentence-granular `StreamingTtsRunner`.
- Voice quality noticeably below Kokoro (older VITS-style).
- **Verdict**: rejected — archived + weaker quality.

### 3. Coqui XTTS-v2 (`coqui-ai/TTS`)

- MPL-2.0. Highly expressive, voice cloning, 16 languages.
- **Coqui the company shut down in 2024**; the repo is in maintenance
  mode with few open issues/pulls. Torch dependency is heavy (~GBs) and
  slow on CPU; streaming exists but is chunkier than Kokoro's.
- No phoneme-granular viseme output (would break Phase 5.5 lip sync).
- **Verdict**: rejected — maintenance risk + torch weight + no phoneme stream.

### 4. MeloTTS (`myshell-ai/MeloTTS`)

- MIT. Fast, multilingual, light.
- Naturalness below Kokoro (flatter prosody on longer utterances).
- ONNX builds exist but the official package is PyTorch.
- **Verdict**: rejected — no clear quality win over Kokoro.

### 5. StyleTTS2

- MIT. Very expressive (emotion/pace control).
- Requires torch; no native streaming; heavier; prosody control adds
  complexity the current pipeline doesn't need.
- **Verdict**: rejected — torch + no streaming + over-scoped.

### 6. F5-TTS / E2-TTS (SWivid)

- MIT. Excellent naturalness (diffusion-based), zero-shot cloning.
- Large (~1 GB+), torch, slow (many seconds per sentence), not
  streaming-friendly for a wake-word desktop companion.
- **Verdict**: rejected — latency + weight fail the hard constraints.

### 7. OuteTTS / Zonos / ChatTTS / Bark

- ChatTTS: Apache-2.0 but English quality trails, and it's tuned for
  Chinese-first conversation.
- Bark: slow, heavy, no clean phoneme timing.
- OuteTTS/Zonos: very new, torch, not mature enough for a stable
  desktop product.
- **Verdict**: rejected.

## Decision

**Retain Kokoro-82M** (`kokoro-onnx`), with two expressiveness levers
already available in the current pipeline:

1. **Voice selection** — `settings.voice.tts_voice` (default `af_heart`).
   Kokoro ships ~30+ voices (AF/AM/BF/BM families). The companion's
   `voice.json` can select a warmer/richer voice without code changes.
2. **Speed/pace** — `settings.voice.tts_speed`; subtle pace tuning
   changes perceived prosody.

Rationale: Kokoro is the only candidate that simultaneously satisfies
*all* hard constraints (Apache/MIT, actively maintained, streaming,
<150 ms latency, phoneme-granular visemes, ~80 MB quantized). The more
expressive models (XTTS, StyleTTS2, F5) fail the latency/streaming/
lip-sync constraints or carry torch dependency + maintenance risk.
Replacing the engine here would regress the working end-to-end pipeline.

## Future extension points

- **TTS backend interface** (`TtsService` protocol + `KokoroTtsService` /
  `StubTtsService`) is provider-agnostic. A future phase can add an
  `F5TtsService` or `XttsService` behind the same interface without
  touching the orchestrator, runner, or shell.
- **Voice profiles** — per-companion `voice.json` already exists; expose
  voice + pace + (future) emotion tags in the companion manifest.
- **Emotion hints** — when a future phase adds emotion-aware prompts,
  pass an emotion token through `StreamingTtsRunner.enqueue_sentence`
  and map it to voice/pace parameters.
