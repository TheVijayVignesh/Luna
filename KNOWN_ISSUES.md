# Known Issues

Confirmed technical limitations, deferred work, and current
constraints. **Only real, observed problems live here** — no
feature ideas, no "would be nice to have", no TODOs.

Each entry follows:

```
### N. <title>
Status: <open | mitigated | accepted>
Found in: <phase>   (e.g. "Phase 1.1", "Phase 3.1")
Symptom:   <one-sentence observable consequence>
Workaround: <what we do today, if anything>
Fix:       <where in the plan it lands, or "no fix planned">
```

---

### 1. Headless envs cannot exercise the audio-capture path
Status: accepted
Found in: Phase 1
Symptom: VAD / wake-word / WhisperKit STT only run with a real
microphone. CI runs on `macos-14` GitHub-hosted runners, which are
x86_64 (no Apple Silicon ANE). The Phase 1.1 smoke uses a Python
fake-bridge that injects VadState/WakeWord/SttPartial/SttFinal events
into the IPC, so the wire and the brain pipeline are exercised; the
actual AVAudioEngine passive-input-tap path is verified locally only.
Workaround: the Swift bridge has a `--no-audio` mode (planned) that
replaces the input tap with a fixture file; the fixtures live in
`tests/fixtures/` once we add them.
Fix: Phase 8 ships the Swift bridge's fixture-driven test path so CI
exercises the wire end-to-end without a real microphone.

### 2. VAD phoneme timing is not exposed by `kokoro-onnx` 0.4.0
Status: accepted
Found in: Phase 3.1
Symptom: `Kokoro.create_stream` returns `(samples, sample_rate)` only.
Per-phoneme duration is internal. The lip-sync pipeline maps Kokoro's
positional phoneme index to ARKit visemes (32-bucket approximation) and
falls back to audio-amplitude (RMS) when the index doesn't carry a
meaningful id. Phoneme-precise mouth shapes (jaw + lip + tongue) are
therefore approximate, not exact.
Workaround: `LipSync.ts` Preston-Blair mapping + amplitude fallback.
Fix: re-evaluate when `kokoro-onnx` exposes per-phoneme duration; swap
the mapping in `assistant.tts.service.KokoroTtsService.synthesize` to
return a `(samples, sample_rate, phoneme_id)` per chunk.

### 3. Real VRM model file is not bundled in the repo
Status: mitigated (procedural head; full VRM in Phase 4.1)
Found in: Phase 3.2
Symptom: Phase 3.2 ships a procedural Three.js head built from
primitives (sphere head + eyes + ellipsoid mouth). The renderer has
`loadVRM(url)` stubbed; a real `loadVRM` lands in Phase 4.1.
Workaround: the procedural head stands in. Tauri shell runs
`tauri-plugin-window-vibrancy` and `setAlpha(0)` for transparency.
Fix: Phase 4.1 sources a CC0 / CC-BY VRM 1.0 file and integrates it
via `@pixiv/three-vrm` v3.

### 4. CI runners are Intel macOS, not Apple Silicon
Status: accepted
Found in: Phase 0
Symptom: GitHub-hosted `macos-14` runners are x86_64. Apple
Silicon-specific paths — Silero VAD via Core ML on ANE, `onnxruntime`
on ARM — are not exercised in CI.
Verified locally on an M-series Mac only.
Workaround: CI focuses on the wire format, the brain orchestrator, the
SDK integration, and the Tauri-side TypeScript. Apple-Silicon-only
checks are run locally before a release.
Fix: hosted Apple Silicon runners are a GitHub Actions feature request;
no fix planned in this product cycle.

### 5. Multi-monitor persistence schema is in place but unverified
Status: accepted
Found in: Phase 1
Symptom: `tauri-plugin-store` keys are written (`assistant://window/position`)
and `app.manage(store)` wires the store, but the multi-display code
path was not tested on a system with > 1 physical monitor. The local
verification env has only the laptop's built-in display.
Workaround: the Rust path reads `monitor_from_point` and falls back to
the primary monitor; window positions persist as a flat `{x, y, w, h,
monitor_uuid}` blob keyed by `monitor_uuid`.
Fix: Phase 8 will run the existing `phase1-smoke.sh` on a multi-monitor
host; if it passes, we close this.

### 6. KnowledgeFact seeding is wired in the demo but not the wizard
Status: mitigated
Found in: Phase 2 M2
Symptom: the `InMemoryKnowledgeStore` is seeded manually in tests and
in `scripts/e2e-demo.sh`. The Tauri shell's first-run wizard that
prompts the user for their first `KnowledgeFact` (preferences, hardware,
default avatar) is not yet built.
Workaround: the demo seeds one fact directly via
`InMemoryKnowledgeStore.upsert`.
Fix: Phase 7 builds the first-run wizard; the demo's seed path is
removed.

### 7. Kokoro 82M is the FP32 variant (310 MB), not int8
Status: accepted
Found in: Phase 3.1
Symptom: the model file the installer downloads is `kokoro-v1.0.onnx`
(310 MB). The Kokoro release also publishes `kokoro-v1.0.int8.onnx`
(~155 MB) which would halve on-disk size at the cost of model-accuracy
verification.
Workaround: ship the FP32 model; bandwidth is acceptable for v0.1.
Fix: future perf work, gated on accuracy-vs-size evaluation.

### 8. Semantic-store table is not pre-created
Status: accepted (graceful)
Found in: Phase 2 M2
Symptom: the first time a turn runs, `LanceDBSemanticStore.search`
warns `"Table 'semantic_chunks' was not found"`. The orchestrator
catches the warning and proceeds with an empty semantic context. The
table is created on the first `.upsert(...)` call.
Workaround: the warning is logged once per session. No user-visible
problem; memory context is correct on subsequent turns.
Fix: call `LanceDBSemanticStore._ensure_table()` from
`MemoryStores.__init__` to create the table eagerly. Tracked; trivial.

### 9. SQLiteEpisodicStore is single-writer
Status: accepted
Found in: Phase 2 M2
Symptom: `SQLiteEpisodicStore` opens a single connection in WAL mode.
Concurrent writes from multiple `run_turn` invocations would serialise
on the WAL writer. We do not run concurrent turns today, so the limit
is not observed in production.
Workaround: nothing in the orchestrator runs parallel turns. WAL mode
gives us safe concurrent reads.
Fix: only relevant if Phase 7+ adds multi-session concurrency. WAL +
multiple connections is the straightforward next step.

### 10. The orchestrator swallows Claude-SDK errors as `StreamEvent(type="error")`
Status: accepted
Found in: Phase 2 M1
Symptom: when the SDK subprocess fails (auth, model not found,
network), the `claude-agent-sdk` raises `ProcessError` or
`CLIConnectionError`. The orchestrator catches it and emits a single
`StreamEvent(type="error", error_code=..., error_message=...)`. The
Tauri shell displays the error message but does not retry.
Workaround: errors are surfaced verbatim via the publisher; the user
sees them in the HUD.
Fix: the heartbeat watchdog (already wired) detects stream stalls and
triggers respawn; surface a `permission_decision` retry event. No fix
needed unless users report repeated failures.

### 11. `KokoroTtsService.synthesize` is CPU-bound
Status: accepted
Found in: Phase 3.1
Symptom: Kokoro's inference holds the GIL for ~1-2 s per call. We wrap
the call in `asyncio.to_thread` so the orchestrator's event loop
doesn't block. While the call runs, the audio bridge's `tts_*` events
arrive after the synthesis completes, with no progressive streaming
beyond what `create_stream` yields.
Workaround: the `TtsDispatcher` is async-aware and accepts frames
incrementally; for v0.1, the first sentence is fully synthesised before
TtsStart emits.
Fix: Phase 8 can switch to a streaming-first variant of Kokoro when
the upstream library exposes a sentence-by-sentence API.

### 12. Avatar JSON-driven `mood` is not wired
Status: deferred
Found in: Phase 3.2
Symptom: `IdleSystem` exposes `setMood(...)` but Phase 3.2's `App.tsx`
does not feed it; the avatar only reflects the amplitude-driven mouth
state. Mood states (happy / listening / thinking) would drive the
underlying VRM expression manager once a real VRM is wired.
Workaround: mouth opens on audio amplitude; eye blink runs on a
Poisson timer; head sway runs on a Perlin timer. These look "alive"
without a mood.
Fix: Phase 4.3 maps Claude's `text_delta` cadence to mood (e.g. fast
deltas = thinking, low cadence = listening) and exposes a small
React state store to drive the renderer.

### 13. Silhouette publish latency on rapid blinks
Status: accepted
Found in: Phase 4.4
Symptom: `VRMRenderer.ts` publishes the silhouette mask every 200 ms.
A click landing between two publish ticks can hit a stale mask
(e.g. the avatar's eye is open at the moment of click but the
cached mask says closed). The hit-region is accurate to ±100 ms
worst-case.
Workaround: the mask is small (504 bytes) and the renderer
already does the read; we can publish at 60 Hz if real users
report misses. The 200 ms cadence is sufficient for v0.1.
Fix: raise the publish rate to 60 Hz or move to a synchronous
readback on `hitTest:`. The cost trade-off is documented in
ADR-024.

### 14. `webglcontextlost` recovery re-creates the scene from scratch
Status: accepted
Found in: Phase 4.4
Symptom: when the GPU context is lost (e.g. macOS dock/undock,
display sleep), `VRMRenderer._onContextRestored` re-applies the
resize but does not re-load the VRM. The procedural head keeps
working; the real VRM (if it had loaded) shows a blank canvas
until the page is reloaded.
Workaround: reloading the panel recovers. A context loss is
rare; most users never see one.
Fix: extend `_onContextRestored` to re-invoke `loadVRM(url)`
with the previously cached URL. The hook is in place; the
implementation is two lines.

### 15. `cocoa` crate deprecation warnings
Status: accepted
Found in: Phase 4.4 (and earlier phases)
Symptom: every `msg_send!` in `panel.rs`, `vibrancy.rs`,
`click_through.rs`, `monitor.rs` produces a `use of deprecated
type alias 'cocoa::base::id'` warning. The migration target is
`objc2` (per the original ADR-015).
Workaround: warnings only; the code compiles and the tests pass.
Fix: scheduled for a Phase 5+ cleanup. Migration is mechanical
(`cocoa::base::id` → `objc2::runtime::AnyObject`,
`cocoa::foundation::NSRect` → `objc2-foundation::NSRect`, etc.)
but touches every `unsafe` block.

---

When an issue is closed, move it to `KNOWN_ISSUES_CLOSED.md` with the
commit that fixed it. Don't delete — the closed list is part of the
project's audit trail.
