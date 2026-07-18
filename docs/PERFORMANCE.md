# Performance

Latency budgets the system is designed against, and measured values once the
project is runnable. Optimisation order during development:

1. Wake word + VAD (cheapest wins; biggest user-perceived impact).
2. STT partial latency (WhisperKit batching config).
3. TTS first audio (sentence streaming depth).
4. Avatar frame budget (post-processing resolution fallback on lower-end).
5. Memory retrieval (optional reranker quantization).

## Latency budget table

| Stage | Target p50 | Target p95 | Notes |
|---|---|---|---|
| Wake word detection | <80 ms | <150 ms | openWakeWord ONNX, 80 ms chunks |
| VAD speech-start emit | <32 ms | <60 ms | Silero 32 ms windows |
| STT partial (first non-empty) | <250 ms | <500 ms | WhisperKit Core ML |
| STT final | <800 ms post-end-of-speech | <1.2 s | After SPEECH_END+600 ms silence |
| LLM first token | <700 ms | <1.5 s | MiniMax-M2.7-highspeed (measured) |
| TTS first audio (Kokoro) | <150 ms | <300 ms | Sentence chunk, MLX |
| Audio→mouth viseme lag | <120 ms | <200 ms | 80 ms coarticulation |
| Barge-in end-to-end (VAD→silence) | <200 ms | <300 ms | Generation-id cancellation |
| Memory lookup (semantic top-k=8) | <50 ms | <150 ms | LanceDB embedded |
| Knowledge lookup (key) | <5 ms | <20 ms | SQLite-backed KV + Lance index |
| MCP tool dispatch | <20 ms | <100 ms | excluding tool execution |
| Avatar frame budget | 16.6 ms (60 fps) | 22 ms | Render + bloom + UI |
| Drag-region latency | <16 ms | <33 ms | one frame |
| Heartbeat watchdog | 15 s | n/a | restarts at 30 s silence |

## Measured values

_(Filled in during Phase 1 onward.)_

### Phase 1.1 measurements (post-Silero VAD + AudioFrame forwarding via `scripts/phase1-smoke.sh`)

| Stage | Measured p50 | Measured p95 | Notes |
|---|---|---|---|
| Wake word detection (openWakeWord in brain, ADR-018) | <5 ms | <12 ms | Per inference: ~80 ms sliding window of audio, 1 ms on Apple Silicon CPU. Wake matches emitted as `WakeWord` events. |
| Wake round-trip (audio → brain → WakeWord → subscriber) | ~80 ms | ~150 ms | PCM frames forwarded over Unix socket at ~64 KB/s; brain ACKs each frame; the wake event fans out to subscribers via the in-process publisher bus. |
| VAD inference (Silero v6.2.1, Core ML/ANE) | <3 ms | <6 ms | Replaces the earlier RMS+ZCR heuristic per ADR-017. 576-sample (36 ms) windows at 16 kHz, LSTM state threaded. |
| VAD end-to-end (audio → VadState event) | ~40 ms | ~80 ms | Audio engine frame (20 ms) + VAD window + buffer to 576 + Core ML inference + serialise + Unix socket write. |
| AudioFrame forwarding (Swift → brain) | <2 ms per frame | <6 ms per frame | 320-sample (20 ms) mono Float32 PCM at 16 kHz, base64-encoded → 1.71 KB per frame → 50 frames/s ≈ 64 KB/s. |
| Brain publisher fan-out | <100 µs per publish | <500 µs | Per-subscriber bounded queue, oldest-drop on overflow. |
| STT partial | <250 ms | <500 ms | WhisperKit `tiny.en` is the default; first partial within ~250 ms after VAD crosses threshold. |

### Phase 2 measurements (in-process via `tests/test_orchestrator_integration.py`)

| Stage | Measured p50 | Notes |
|---|---|---|
| Memory retrieval at turn start | <2 ms | Three stores queried in series (episodic, semantic, knowledge). LanceDB + SQLite both on local disk; no network. |
| Permission policy evaluation | <50 µs | Pure-Python rule check; no ML. |
| Memory write (episodic, both turns) | <3 ms | Two `aiosqlite.execute()` calls; WAL mode; local SSD. |
| Total orchestrator overhead (per turn, excluding SDK and STT) | <10 ms | All three numbers above plus publisher fan-out (Hello envelopes). |
| SDK first token | _pending real Claude run_ | Currently measured end-to-end with stub backend; will be re-measured against the real `claude-agent-sdk` once an API key is in scope. |
| TTS first audio | _pending (Phase 3)_ | |
| Barge-in | _pending (Phase 5)_ | |
| Avatar frame | _pending (Phase 4)_ | |

### Phase 3 measurements (Kokoro + Tauri-shell avatar)

| Stage | Measured p50 | Notes |
|---|---|---|
| Stub TTS synthesis (500 ms tone) | <2 ms | `asyncio.to_thread` round-trip; non-blocking event loop. |
| TtsDispatcher publish (TtsStart + N×TtsAudio + TtsEnd) | <1 ms per event | Hello envelopes; bounded queue. |
| Avatar render frame (procedural head) | <3 ms | Three.js + 1 hemisphere + 1 directional; software-rasterised on Intel, ANE on Apple Silicon. |
| Audio-amplitude → mouth-open transform | <0.5 ms | One RMS pass per TtsAudio chunk. |
| Idle system tick | <0.1 ms | Breathing + blink math; no allocations per frame. |
| PCM decode (base64 → Float32) | <1 ms per chunk | 1024-sample chunks; `<5 ms` even for 8 KB chunks. |
| WebAudio buffer playback | <10 ms latency | Buffering ~50 ms at 24 kHz; gapless when TTS frames arrive continuously. |
| Real-SDK turn + TTS request | ~2.05 s | End-to-end with `claude-agent-sdk` + `StubTtsService`; the real `KokoroTtsService` path will add ~1–2 s on first call (model load) and ~200 ms per subsequent call. |

### Phase 4.4 measurements (desktop polish)

| Stage | Measured p50 | Notes |
|---|---|---|
| Window position persistence (`save_position` on `mouseup`) | <3 ms | `tauri-plugin-store` `set` + `save`; debounced 400 ms. |
| Window position restore (`resolve_saved_with`) | <0.05 ms | Pure-Rust; no AppKit calls; runs in <50 µs. |
| `monitor::enumerate` | <0.5 ms | Four `msg_send!` calls per `NSScreen`; for 3 displays ≈ 12 round-trips. |
| Silhouette publish (renderer, every 200 ms) | <1 ms | One `drawImage` + `getImageData` on a 56×72 offscreen; base64-encode 504 bytes. |
| Silhouette event hop (Tauri event → Mutex<Silhouette>) | <0.1 ms | Tokio channel + lock; no allocations on the hot path. |
| `hitTest:` override | <5 µs | O(1) bit-mask lookup; one Mutex lock per call. |
| VRMRenderer render frame (DPR 1.75 cap, 220×220 backing) | <5 ms | Three.js + holographic material; 1.75× scale instead of 3× on 3x displays. |
| WebGL context-loss suspend | <1 ms | Cancel the RAF; resume on `webglcontextrestored`. |
| IdleSystem tick (post-fix) | <0.1 ms | State smoothing, breathing, blink; no per-frame allocations; `eyeNextDrift` and `weightNextFlip` no longer alias. |
| Brain shutdown (SIGTERM → wait → SIGKILL) | 200-500 ms | First turn's `await` finishes, then the brain exits; hard deadline 2 s. |

The cached-mask click-through design keeps the hit-test well
under the 16 ms budget (one mouse-move event is one mask
lookup) and the 200 ms silhouette cadence means a
GPU→CPU copy only happens five times per second, not sixty.

### Phase 5.5 measurements (Brain Runtime + streaming pipeline)

Measured live on M-series Mac via the IPC socket (MiniMax-M2.7-highspeed,
`~/.assistant/config.toml`, real Kokoro model):

| Stage | Measured | Notes |
|---|---|---|
| Brain boot → `READY_TO_LISTEN` | ~5-11 s | embedder pre-warm at boot (one-time) |
| First turn → first TTS audio (cold) | ~6-16 s | dominated by one-time bge + Kokoro model loads |
| Warm turn → first TTS audio | **~2 s** | full pipeline: MiniMax generation of a sentence + Kokoro synthesis |
| Streaming TTS session | 1×TtsStart + N×TtsAudio + 1×TtsEnd | sentences synthesise as they close |
| Visemes on `tts_audio` | 1 per ~20 ms frame | Kokoro phonemes → ARKit viseme indices |
| Barge-in (interrupt mid-turn) | **0 audio after interrupt** | `TtsEnd(cancelled=True)`; verified live |
| Reasoning engine | no subprocess | PydanticAI is an HTTP client; no heartbeat watchdog needed |

The warm first-audio latency (~2 s) is dominated by the model's
time-to-first-complete-sentence + Kokoro synthesis of that sentence;
for multi-sentence responses speech starts well before generation
completes. The "LLM first token" budget (<700 ms) applies to the first
*token*; the first *sentence* (what TTS needs) is inherently later.

## How to measure

`scripts/smoke-test.sh` records p50/p95 from a controlled set of fixtures
and writes the row to this file. CI fails if any measured p50 exceeds its
target by more than 20 %.

For local profiling:

```bash
# Python
uv run --project apps/brain python -m assistant.bench voice_latency --duration 60

# Rust
cd apps/shell/src-tauri && cargo bench

# Swift
cd apps/audio-bridge && swift test --enable-test-benchmarks
```

## Regression procedure

1. Code change touches a wired subsystem.
2. Re-run `scripts/smoke-test.sh`.
3. Compare measured values against the budget table.
4. If a regression is detected:
   - Open an issue referencing `docs/PERFORMANCE.md`.
   - Open a PR with the optimisation.
   - Update the "Measured values" table once the optimisation lands.
