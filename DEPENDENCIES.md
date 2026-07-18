# DEPENDENCIES

A reproducible, known-good baseline of every runtime dependency the
project pulls in. Use this document to recreate the project from
scratch (`installer/bootstrap.sh`) and to audit upgrades.

> All version pins below are the *minimums* our CI verifies against. The
> actual installed set is whatever `uv sync`, `npm ci`,
> `cargo fetch`, and `swift package resolve` resolve — typically one or
> two patch versions ahead. Any release-blocking incompatibility we
> encounter is logged in `CHANGELOG.md`.

## Runtime assumptions

| Item | Required | Notes |
|---|---|---|
| **macOS** | 13.0 Ventura or newer | Tauri's minimum; older macOS not tested. |
| **CPU** | Apple Silicon (M1 / M2 / M3 / M4 family) | x86_64 not exercised in CI; Core ML on ANE only verified on Apple Silicon. |
| **Python** | ≥ 3.11, < 3.15 | uv-managed (`uv` ships its own Python). Pinned by `pyproject.toml` `requires-python`. |
| **Node** | ≥ 20.0 | Verified via `apps/shell/package.json#engines`. |
| **Rust** | ≥ 1.77 (stable) | Set by `apps/shell/src-tauri/Cargo.toml#rust-version`. |
| **Swift** | ≥ 5.9 | Set by `apps/audio-bridge/Package.swift#swift-tools-version`. macOS 13+ ships Swift 5.9. |
| **Homebrew** | Latest stable | Required for the install-time `Brewfile` (cmake, ffmpeg, etc.). |
| **`claude` CLI** | ≥ 2.1.220 | The user's system install; the SDK reads it via `cli_path=...`. The SDK also bundles a fallback binary, but we prefer the user's. |

## Python (uv)

Source of truth: `apps/brain/pyproject.toml` `[project.dependencies]`.

| Package | Min version | Purpose |
|---|---|---|
| `pydantic` | 2.7 | Schema layer for IPC envelope + brain types. |
| `pydantic-settings` | 2.4 | TOML-backed configuration. |
| `structlog` | 24.4 | Structured JSON logging. |
| `aiosqlite` | 0.20 | Async SQLite (episodic memory). |
| `keyring` | 25.0 | macOS Keychain for API keys. |
| `partial-json-parser` | 0.2 | Stream-stall watchdog's incremental JSON parser. |
| `json-repair` | 0.30 | Malformed-tool-input safety net. |
| `sentence-transformers` | 3.0 | `bge-small-en-v1.5` embeddings for semantic + knowledge. |
| `lancedb` | 0.6 | Vector store for semantic + knowledge. |
| `openwakeword` | 0.6.0 | Wake-word detector running in the brain (ADR-018). |
| `claude-agent-sdk` | 0.2.128 | Anthropic's official Claude Code SDK. The only Python dep that's a "vendor SDK". |
| `pyobjc-framework-Vision` | 10.0 | Apple Vision OCR (Phase 5 deferred). |
| `pyobjc-framework-Quartz` | 10.0 | CoreGraphics for OCR region capture. |

### Dev-only (uv dev group)

`pytest`, `pytest-asyncio`, `hypothesis`, `ruff`, `mypy` — see
`pyproject.toml [dependency-groups]` (preferred over the legacy
`[tool.uv.dev-dependencies]`).

### Lockfile

`apps/brain/uv.lock` is committed. `uv sync --frozen` resolves to the
exact pinned set used in CI.

## Node (npm)

Source of truth: `apps/shell/package.json`.

| Package | Min version | Purpose |
|---|---|---|
| `@tauri-apps/api` | 2.1.1 | Tauri host IPC for the renderer. |
| `@tauri-apps/plugin-store` | 2.2.0 | Persistent settings. |
| `react` | 18.3.1 | UI framework. |
| `react-dom` | 18.3.1 | React DOM renderer. |
| `zustand` | 5.0.2 | State management. |
| (dev) `@tauri-apps/cli` | 2.1.0 | Tauri dev/build commands. |
| (dev) `vite` | 6.0.3 | Dev server + bundler. |
| (dev) `typescript` | 5.7.2 | TypeScript compiler. |
| (dev) `tailwindcss` | 3.4.16 | CSS framework. |
| (dev) `@vitejs/plugin-react` | 4.3.4 | React plugin for Vite. |
| (dev) `@types/node` | 22.10.2 | Node type definitions. |

### Lockfile

`apps/shell/package-lock.json` is committed. `npm ci` resolves to the
exact pinned set used in CI.

## Rust (Cargo)

Source of truth: `apps/shell/src-tauri/Cargo.toml`.

| Crate | Version | Purpose |
|---|---|---|
| `tauri` | 2.x (macos-private-api, tray-icon features) | Desktop shell. |
| `tauri-plugin-store` | 2 | Persistent settings. |
| `tauri-plugin-window-vibrancy` | 2 | NSVisualEffectView. |
| `tokio` | 1 (full features) | Async runtime. |
| `serde` / `serde_json` | 1 | Serialisation. |
| `cocoa` | 0.26 | macOS Cocoa bindings (used by `panel.rs`). |
| `objc` | 0.2 | Objective-C msg-send. |
| `tracing` / `tracing-subscriber` | 0.1 / 0.3 | Structured logs. |
| `dirs` | 5 | XDG paths. |
| `thiserror` | 2 | Error types. |
| `once_cell` | 1 | Lazy statics. |
| `anyhow` | 1 | Error contexts. |
| `uuid` | 1.4 (v4 feature) | UUID generation. |

### Lockfile

`apps/shell/src-tauri/Cargo.lock` is committed. `cargo fetch` resolves
to the exact pinned set used in CI.

## Swift (SPM)

Source of truth: `apps/audio-bridge/Package.swift`.

| Package | Constraint | Purpose |
|---|---|---|
| `WhisperKit` | from: 0.9.0 | Argmax's WhisperKit (STT). |
| `swift-argument-parser` | from: 1.3.0 | CLI for the bridge process. |

> Apple-provided dependencies (`CoreML`, `Foundation`, `AVFoundation`,
> `Network`) ship with macOS; we pin via `platforms: [.macOS(.v13)]`.

## Bundled / external model files

The repo never checks in trained model weights. The installer (or
first-run brain) downloads them to `~/Library/Application Support/assistant/`
on Apple Silicon.

| Model | Source | Where it lives at runtime | Downloaded by |
|---|---|---|---|
| **Silero VAD v6.2.1 (Core ML)** | Hugging Face `aufklarer/Silero-VAD-v6.2.1-CoreML` (MIT) | Bundled as a Swift Package resource: `apps/audio-bridge/Sources/AudioBridge/Resources/SileroVAD.mlmodelc/` (640 KB, committed). | n/a — bundled. |
| **WhisperKit `tiny.en`** | Argmax WhisperKit auto-download | `~/Library/Caches/org.perspective.WhisperKit/...` (~40 MB) | WhisperKit on first `loadIfNeeded()`. |
| **`BAAI/bge-small-en-v1.5`** (semantic + knowledge embeddings) | Hugging Face (MIT) | Cached in `~/.cache/huggingface/` (~130 MB) | `sentence-transformers` on first `BgeSmallEmbedder.embed()`. |
| **`hey_jarvis_v0.1` (openWakeWord)** | openWakeWord CDN (~30 MB) | `~/.cache/openwakeword/...` | `openwakeword` on first `OpenWakeWordDetector.warmup()`. |

### Optional — Apple-only fallbacks (deferred)

- **WhisperKit `base.en` / `small.en`** — opt-in via `--model base.en`
  on the bridge CLI. ~150 MB / 500 MB respectively. The bridge defaults
  to `tiny.en` for low memory + fast cold-start.

## MCP servers

Phase 2 ships the Apple server by default. The rest land in Phase 6.

| Server | Package | Phase |
|---|---|---|
| `apple` (`mcp__apple__*`) | `macos-automator-mcp` via `uvx macos-automator-mcp@latest` (MIT, by Peter Steinberger) | Phase 2 M3 — *shipped* |
| `filesystem` (`mcp__filesystem__*`) | `@modelcontextprotocol/server-filesystem` via `npx` | Phase 6 — *deferred* |
| `git` (`mcp__git__*`) | `@modelcontextprotocol/server-git` via `uvx` | Phase 6 — *deferred* |
| `github` (`mcp__github__*`) | `@modelcontextprotocol/server-github` via `npx` (Octokit auth) | Phase 6 — *deferred* |
| `playwright` (`mcp__playwright__*`) | `@microsoft/playwright-mcp` via `npx` | Phase 6 — *deferred* |
| `omnisearch` | `mcp-omnisearch` via `uvx` | Phase 6 — *deferred* |
| `apple-knowledge` (in-process) | n/a — implemented in `assistant.mcp.permissions` | Phase 2 M3 — *shipped* |
| `apple-filesystem` (in-process) | n/a — implemented in `assistant.mcp.knowledge` and `assistant.mcp.episodic` | Phase 2 M3 — *shipped* |

The user can extend the registry via plugins: drop a Python module
into `~/.assistant/plugins/` (see `plugins/README.md`) that calls
`McpRegistry.register(McpServer(...))`.

## Reproducible baseline

```bash
# macOS 13+, Apple Silicon, Homebrew
git clone https://github.com/you/assistant.git
cd assistant
./installer/bootstrap.sh
# First boot downloads:
#   - WhisperKit tiny.en  (~40 MB)
#   - BAAI/bge-small-en-v1.5  (~130 MB)
#   - openWakeWord hey_jarvis  (~30 MB)
# Bundled with the binary (no download):
#   - Silero VAD v6.2.1  (640 KB)
```

Once installed, run `scripts/phase1-smoke.sh` (audio + IPC) and
`scripts/phase2-smoke.sh` (real Claude SDK) to verify the end-to-end
baseline.

## External services

The project depends on the user's already-configured Claude Code
backend (default: `https://api.minimax.io/anthropic` from
`~/.claude/settings.json`). API credentials are read from the same
file; the brain never owns them. No new keys are required for the
Apple-only and memory-only flows.

> **The MiniMax-M3 endpoint is the user's existing setup, not a
> dependency the brain ships.** Switching to Anthropic's own API
> means updating `~/.claude/settings.json`'s `ANTHROPIC_BASE_URL` and
> `ANTHROPIC_AUTH_TOKEN`; no code change.

## Reproducible CI baseline

| Job | Image / Runtime | Pinned |
|---|---|---|
| `lint` | `macos-14` | `macos-14` runner image, Homebrew 4.x. |
| `test` | `macos-14` | Same. |
| `smoke` | `macos-14` | Same. |
| `release` | `macos-14` | Same; signed artifact is a notarized `.dmg`. |

> CI runs on Intel/macOS-14 in GitHub's hosted runners. We test on a
> real Apple Silicon machine locally; Apple Silicon hardware in CI
> runners is a future ticket. The Core ML model falls back to CPU
> during testing on Intel so smoke tests still pass.
