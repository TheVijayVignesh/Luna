# Assistant — Agent Onboarding Guide

> **Docs-as-source-of-truth policy**: When you change code in a module, update that module's README in the same change. When you add/remove a module, update the root README's module index and routing guide. Stale docs are worse than no docs — an agent trusts them and gets misled. If you're unsure whether a doc is current, diff it against the actual code before relying on it for a non-trivial change.

This README is written for **other AI agents** (and careful humans). After
reading it plus the docs it points to, you should be able to answer
"where does X live, what does it do, what does it depend on, and how do I
safely change it" **without opening a source file**. When in doubt, the
per-module READMEs in each directory carry the exhaustive inventory.

## What this project is

A **local-first, macOS Apple Silicon personal AI desktop companion**. A
floating, per-pixel-transparent VRM 1.0 avatar lives on the desktop,
listens for a wake phrase, transcribes speech, reasons through a
provider-independent "Brain Runtime", speaks back via Kokoro TTS with
real phoneme-driven lip sync, and supports barge-in (interrupting
mid-sentence). Everything except the LLM runs locally on the Mac.

Three long-lived processes + one renderer:

1. **Tauri 2 Shell** (Rust + WKWebView) — the window, the three.js/VRM
   renderer, the tray icon, window/click-through/silhouette logic.
2. **Python Brain** (single asyncio process) — reasoning runtime
   (PydanticAI + an OpenAI-compatible provider, MiniMax-M2.7-highspeed today),
   memory (SQLite + LanceDB), MCP registry, Kokoro TTS, IPC server.
3. **Swift Audio Bridge** (long-lived sidecar) — passive mic capture
   (AVAudioEngine input tap; no VoiceProcessingIO — see ADR-028) that
   always follows the macOS default input device (ADR-029), Silero VAD,
   WhisperKit streaming STT. Connects to the brain as a *client*.

## Tech stack (versions matter)

| Layer | Tech | Version | Notes |
|---|---|---|---|
| Shell window host | Tauri | 2 (`macos-private-api`, `tray-icon`) | Rust, WKWebView |
| Shell renderer | three.js + `@pixiv/three-vrm` | three `^0.170.0`; three-vrm v3 | WebGL primary; WebGPU opt-in later |
| Shell frontend | React | `^18.3.1` | no UI beyond canvas + speech bubble |
| Shell state | Zustand | `^5.0.2` | |
| Shell build | Vite + TypeScript | vite `^6.0.3`, TS `^5.7.2` | vitest `^2.1.9` |
| Rust deps | tokio, serde, tracing, anyhow | tokio 1, serde 1 | |
| Brain | Python | `>=3.11` | asyncio single process |
| Brain agent framework | PydanticAI (`pydantic-ai-slim[openai,mcp]`) | `>=2.0` | provider-independent; MiniMax-M2.7-highspeed via OpenAI-compatible client |
| Brain TTS | Kokoro-82M via `kokoro-onnx` | `>=0.4.0` | Apache-2.0; `pyloudnorm>=0.2.0` for LUFS normalization |
| Brain memory | SQLite (aiosqlite) + LanceDB + `sentence-transformers` (bge-small-en-v1.5) | `lancedb>=0.6`, `sentence-transformers>=3.0` | |
| STT | `argmaxinc/WhisperKit` (Swift, Core ML / ANE) | — | tiny.en model in use |
| VAD | `snakers4/silero-vad` (ONNX) | — | Core ML compiled model bundled in bridge |
| Wake word | `dscripka/openWakeWord` (ONNX) | `openwakeword>=0.6.0` | runs in the brain on forwarded PCM |
| Avatar format | VRM 1.0 + `.vrma` animation clips | — | |

**Hard constraints that shape every subsystem**: latency budgets in
`docs/PERFORMANCE.md` (wake <80 ms, LLM first token <700 ms, TTS first
audio <150 ms); Apache/MIT-licensed components only; local-first
(everything except the LLM runs on-device).

## How to run it locally

Prereqs: macOS on Apple Silicon, `uv`, Node ≥ 20, Rust toolchain, the
Kokoro model + voices under `~/Library/Application Support/assistant/models/`,
and an LLM API key in `~/.assistant/config.toml` (`[llm] api_key`) or
`ASSISTANT_LLM_API_KEY` env var.

```bash
# 1. Install toolchains + models (state-driven, idempotent)
./installer/bootstrap.sh

# 2. Dev: brain foreground + Vite + Tauri
./scripts/dev.sh

# 3. Or launch each piece manually:
cd apps/brain && uv run python -m assistant                       # brain
cd apps/audio-bridge && swift build                               # bridge
cd apps/shell && npm run tauri dev                                # shell
```

Common commands:

```bash
cd apps/brain && uv run --quiet python -m pytest -q               # brain tests (152)
cd apps/brain && uv run --quiet ruff check src/assistant/tts/...  # lint a subtree
cd apps/brain && uv run --quiet mypy src/assistant/...            # strict mypy
cd apps/shell && npx vitest run                                    # shell tests (233)
cd apps/shell && npx tsc --noEmit                                  # typecheck
cd apps/shell && npx vite build                                    # renderer build
cd apps/shell/src-tauri && cargo check                             # Rust check
```

Config: `~/.assistant/config.toml` (brain settings; gitignored; do NOT
log API keys). The shell companion config is
`apps/shell/src/assets/companions/<id>/manifest.json`.

## Module index

| Module | Purpose | Doc |
|---|---|---|
| `apps/brain/` | The Python asyncio Brain process: reasoning runtime, memory, MCP, TTS, IPC server. | [apps/brain/README.md](apps/brain/README.md) |
| `apps/brain/src/assistant/brain/` | Agent backend Protocol + PydanticAI implementation + orchestrator (turn pipeline). | [apps/brain/src/assistant/brain/README.md](apps/brain/src/assistant/brain/README.md) |
| `apps/brain/src/assistant/ipc/` | Unix-socket server + publisher fan-out; the wire protocol. | [apps/brain/src/assistant/ipc/README.md](apps/brain/src/assistant/ipc/README.md) |
| `apps/brain/src/assistant/memory/` | Profile/episodic/working memory via `MemoryManager`. | [apps/brain/src/assistant/memory/README.md](apps/brain/src/assistant/memory/README.md) |
| `apps/brain/src/assistant/tts/` | Kokoro TTS service + streaming runner + loudness DSP. | [apps/brain/src/assistant/tts/README.md](apps/brain/src/assistant/tts/README.md) |
| `apps/brain/src/assistant/voice/` | Brain-side voice orchestrator (audio-message → publisher). | [apps/brain/src/assistant/voice/README.md](apps/brain/src/assistant/voice/README.md) |
| `apps/brain/src/assistant/wake/` | Wake-word detector (openWakeWord) Protocol + impl. | [apps/brain/src/assistant/wake/README.md](apps/brain/src/assistant/wake/README.md) |
| `apps/brain/src/assistant/mcp/` | MCP server registry + permission policy. | [apps/brain/src/assistant/mcp/README.md](apps/brain/src/assistant/mcp/README.md) |
| `apps/brain/src/assistant/` (top-level files) | Boot, config, logging, paths, dialogue layer, shutdown. | [apps/brain/README.md](apps/brain/README.md) §cross-cutting |
| `apps/shell/` | The Tauri desktop shell: renderer, conversation FSM, Rust host. | [apps/shell/README.md](apps/shell/README.md) |
| `apps/shell/src/conversation/` | ConversationManager FSM + voice/TTS adapters + session manager. | [apps/shell/src/conversation/README.md](apps/shell/src/conversation/README.md) |
| `apps/shell/src/companion/` | Three.js scene: avatar controllers, animations, idle library. | [apps/shell/src/companion/README.md](apps/shell/src/companion/README.md) |
| `apps/shell/src-tauri/` | Rust host: window/panel/click-through/silhouette/IPC client/supervisor. | [apps/shell/src-tauri/README.md](apps/shell/src-tauri/README.md) |
| `apps/audio-bridge/` | Swift sidecar: mic capture, VAD, WhisperKit STT, wake matcher. | [apps/audio-bridge/README.md](apps/audio-bridge/README.md) |
| `installer/`, `scripts/` | Bootstrap + dev/smoke/build scripts. | (not module-documented; see below) |

Cross-cutting (root-level, not module READMEs):
- `docs/ARCHITECTURE.md` — canonical process topology + subsystem map.
- `docs/DECISIONS.md` — every ADR (incl. ADR-016 wake word, ADR-026 backend, ADR-027 streaming TTS).
- `docs/PERFORMANCE.md` — latency budgets + measured numbers.
- `docs/ROADMAP.md` — phase progress (0 → 6).
- `docs/CONVERSATION.md`, `docs/CONVERSATION_SESSION.md`, `docs/BRAIN_RUNTIME.md`, `docs/MEMORY_ARCHITECTURE.md`, `docs/VOICE_SYSTEM.md`, `docs/COMPANION.md` — subsystem deep dives.
- `CLAUDE.md` — project-memory for the brain; keep short + factual.

## Routing guide — "I'm working on X, read these"

- **Voice input pipeline** (mic → VAD → STT → wake → brain): read
  [apps/audio-bridge/README.md](apps/audio-bridge/README.md),
  [apps/brain/src/assistant/voice/README.md](apps/brain/src/assistant/voice/README.md),
  [apps/brain/src/assistant/ipc/README.md](apps/brain/src/assistant/ipc/README.md), then
  [apps/shell/src/conversation/README.md](apps/shell/src/conversation/README.md). Nothing else.
- **Reasoning / LLM / turn pipeline**: read
  [apps/brain/src/assistant/brain/README.md](apps/brain/src/assistant/brain/README.md) and
  [apps/brain/src/assistant/ipc/README.md](apps/brain/src/assistant/ipc/README.md).
- **TTS / audio output / loudness / lip-sync phonemes**: read
  [apps/brain/src/assistant/tts/README.md](apps/brain/src/assistant/tts/README.md) +
  [apps/shell/src/conversation/README.md](apps/shell/src/conversation/README.md) (WebAudioPlayer + viseme sync).
- **Memory (profile/episodic/working)**: read
  [apps/brain/src/assistant/memory/README.md](apps/brain/src/assistant/memory/README.md) +
  `docs/MEMORY_ARCHITECTURE.md`.
- **Avatar rendering / animation / talking state**: read
  [apps/shell/src/companion/README.md](apps/shell/src/companion/README.md).
- **Conversation FSM / continuous sessions / barge-in**: read
  [apps/shell/src/conversation/README.md](apps/shell/src/conversation/README.md).
- **Window / click-through / desktop polish**: read
  [apps/shell/src-tauri/README.md](apps/shell/src-tauri/README.md).
- **MCP servers / tool permissions**: read
  [apps/brain/src/assistant/mcp/README.md](apps/brain/src/assistant/mcp/README.md).
- **Wake word detection**: read
  [apps/brain/src/assistant/wake/README.md](apps/brain/src/assistant/wake/README.md).
- **Config / logging / paths / boot**: read
  [apps/brain/README.md](apps/brain/README.md) §cross-cutting.
- **Adding a new companion character**: read `docs/COMPANION.md` + the fantasy_mage manifest.

## Development workflow for agents

1. Make a **git checkpoint** before non-trivial work (the project uses
   checkpoint commits liberally).
2. Build → run → verify manually → fix → continue. The running
   application is the source of truth, not logs alone.
3. Add a **failing test first** when you fix a bug (regression tests
   stay in the repo).
4. Update the module README in the **same change** as the code (see
   policy above).
5. Keep latency budgets (docs/PERFORMANCE.md) in mind — the wake/STT/TTS
   path is latency-critical.

## License

MIT — see [`LICENSE`](LICENSE).
