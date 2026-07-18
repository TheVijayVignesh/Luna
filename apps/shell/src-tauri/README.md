# Tauri Rust Host (`apps/shell/src-tauri`)

## Purpose

The Rust side of the shell: the window/panel, per-pixel click-through via
a silhouette mask, the macOS tray, the brain-process supervisor, and the
IPC client that pumps brain events to the WebView and relays turns back.

It does NOT: reason, render the avatar (the WebView/three.js does), or
capture audio.

## Public interface

Tauri commands (registered in `main.rs` `invoke_handler!`; called from the
renderer via `invoke`):

- `brain_hello(world: String) -> HelloResult` — IPC liveness probe.
- `brain_send_turn(text: String, session_id: Option<String>, generation:
  Option<i64>) -> SendTurnResult` — sends `UserTurnMsg` to the brain.
- `brain_cancel_turn() -> SendTurnResult` — sends `InterruptMsg` (barge-in).
- `brain_status() -> &'static str`
- `current_position() -> Result<PositionInfo, String>`
- `save_current_position() -> Result<(), String>`
- `enumerate_monitors() -> Vec<MonitorInfo>`
- `renderer_alive(stage: String)` — renderer boot-stage logging.

Inward events (Rust → WebView): `assistant://voice_event`,
`assistant://claude_code_event`, `assistant://status`,
`assistant://boot_log`, `assistant://diagnostics`,
`assistant://silhouette_update`.

Modules:

- `supervisor` — `spawn_brain(app, ipc)`, `stop_brain()`,
  `ipc_socket_path()`, `reannounce_ready(app)`. Spawns the Python brain
  with `ASSISTANT_IPC_SOCK`; SIGTERM-then-SIGKILL shutdown; 5 s early-exit
  watcher; forwards brain stdout/stderr as `assistant://boot_log`.
- `ipc` — `BrainIpc` (attach_app, hello_blocking, send_message_blocking,
  spawn_voice_consumer, spawn_silhouette_consumer), `VoiceEvent` /
  `ClaudeCodeEvent` / `SilhouetteUpdate` wire types. The voice consumer
  connects to the brain's main socket, subscribes, and emits every event
  to the WebView.
- `commands` — the Tauri commands above.
- `monitor` — `enumerate()`, `find(id)`, `monitor_at(x,y)`,
  `clamp_to_monitor(...)`, `resolve_saved(...)`.
- `store` — persisted window position (`Position`, `load_position`,
  `save_position`, `resolve`, `capture`) via `tauri-plugin-store`.
- `silhouette` — `Silhouette` reader + `update(...)` (click-through mask).
- `click_through` — `install(window)`; NSWindow `hitTest:` override that
  consults the silhouette mask.
- `panel` — `configure_as_panel(window)`; NSPanel subclass, floating level.
- `vibrancy` — NSVisualEffectView mounting (fixes the orphaned-WKWebView
  bug).
- `menu` — `install_tray(app)`; NSStatusItem tray.

## File inventory

```
Cargo.toml, Cargo.lock     — deps (tauri 2, tokio, serde, tracing, anyhow)
tauri.conf.json            — app config, window, capabilities
capabilities/              — Tauri capabilities (permissions)
entitlements/              — macOS entitlements
icons/                     — app icons
src/main.rs                — entry: builder, window setup, tray, event handling
src/commands.rs            — Tauri command handlers
src/ipc.rs                 — brain IPC client + event unions + consumer loops
src/supervisor.rs          — brain process spawn/supervise/shutdown
src/monitor.rs             — display enumeration + position validation
src/store.rs               — persisted window position
src/silhouette.rs          — silhouette mask reader
src/click_through.rs       — NSWindow hitTest click-through
src/panel.rs               — NSPanel configuration
src/vibrancy.rs            — NSVisualEffectView
src/menu.rs                — tray menu
```

## Data structures / types

- `VoiceEvent` — Rust enum mirroring `brain/types.py` (vad_state,
  wake_word, stt_partial, stt_final, tts_start, tts_audio, tts_end).
  **Must stay in sync** with the Python `Message` union + the TS
  `VoiceEvent`.
- `ClaudeCodeEvent` / `ClaudeCodeShellEvent` — wraps the brain's
  `Hello{world: "type|key=value|…"}` carriers. `claude_code_event_type`
  maps the leading type to the renderer label; unknown types are dropped.
- `HelloFrame` / `ReplyFrame` — the IPC request/reply frames.
- `SilhouetteUpdate` — `{width, height, bits_b64}`; `decode()` →
  `Silhouette`.

## Dependencies

- **Depends on**: `tauri`, `tauri-plugin-store`, `tokio`, `serde`,
  `tracing`, `anyhow`, `uuid`, `base64` (manual decoder), macOS AppKit via
  `objc2`/`cocoa`.
- **Depended on by**: the renderer (invoke + events); the Python brain is
  a *peer* (the shell is its IPC client).

## Invariants & gotchas

- **`VoiceEvent` / `ClaudeCodeEvent` / TS unions must be updated together**
  when the brain adds an event type — three-way sync (Python `Message`,
  Rust enum, TS union).
- **The voice consumer is long-lived**: it connects, sends a `subscribe`
  Hello, and reads forever; on disconnect it retries every 750 ms. The
  5 s `brain_hello` heartbeat from the renderer is a *separate* transient
  connection (don't confuse them).
- **`spawn_brain` must pass `ASSISTANT_IPC_SOCK`** so the brain binds the
  socket the shell connects to. `ipc_socket_path()` honours the env var.
- **Window ordering**: `set_position()` must be called AFTER `show()` on
  macOS (hidden windows ignore position changes). `set_focus()` after
  show to bring the borderless panel forward.
- **Click-through requires the silhouette mask** — the renderer publishes
  it via `assistant://silhouette_update`; without it the whole panel is
  clickable (or fully transparent, depending on mask state).
- **Panel is borderless, per-pixel-transparent, floating level 25, no
  vibrancy** in the redesign. Do not reintroduce chrome.
- **`stop_brain` is SIGTERM → 2 s → SIGKILL** so Python flushes logs.
- **mypy/clippy**: keep Rust clippy + fmt clean; use `tracing` not
  `println!`.
- **Capabilities**: new commands/plugins may need entries in
  `capabilities/`.

## Common tasks

1. **Add a Tauri command**: implement in `commands.rs`, register in
   `main.rs` `invoke_handler!`, call from the renderer.
2. **Add a brain event**: extend `VoiceEvent` (or add to
   `ClaudeCodeEvent`) in `ipc.rs`, emit it in the consumer, and update the
   TS union + Python `Message`.
3. **Change window behaviour**: edit `panel.rs` / `main.rs` setup;
   keep the show-before-position + focus rules.
4. **Change brain supervision**: edit `supervisor.rs` (spawn args, watch
   window, shutdown).

## Testing

```bash
cd apps/shell/src-tauri && cargo check
cd apps/shell && npx vitest run   # shell tests (Rust not unit-tested; covered via commands)
```

Not covered: real macOS window/appkit behaviour (manual verification via
`npm run tauri dev`), real brain IPC round-trips (shell tests stub them).

## Cross-references

[shell parent](../README.md) · [Root README](../../../README.md) ·
[System architecture](../../../ARCHITECTURE.md) ·
[conversation](../src/conversation/README.md) ·
[brain IPC](../../brain/src/assistant/ipc/README.md)
