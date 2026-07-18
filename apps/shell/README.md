# Tauri Shell (`apps/shell`)

## Purpose

The desktop shell: the Tauri 2 Rust host (window, tray, click-through,
silhouette, supervisor, IPC client), the React/three.js renderer
(`src/companion`), and the conversation subsystem (`src/conversation`).
It is the process that owns the window and renders the avatar; it connects
to the Python brain as an IPC client and to the Swift bridge indirectly
(through the brain).

It does NOT: reason (the brain does), capture audio (the bridge does), or
run the LLM.

## Public interface

The shell's outward surface is the set of **Tauri commands** the renderer
invokes (`src-tauri/src/commands.rs`):
- `brain_hello(world) -> HelloResult` — IPC liveness probe (the renderer
  pings every 5 s).
- `brain_send_turn(text, session_id?, generation?) -> SendTurnResult` —
  send a user turn to the brain (`UserTurnMsg`).
- `brain_cancel_turn() -> SendTurnResult` — barge-in (`InterruptMsg`).
- `brain_status() -> &'static str`
- `current_position() / save_current_position() / enumerate_monitors()`
- `renderer_alive(stage)` — boot-stage logging from the renderer.

Inward events (Rust → WebView, via Tauri `emit`):
- `assistant://voice_event` — `VadState`/`WakeWord`/`SttPartial`/`SttFinal`/
  `TtsStart`/`TtsAudio`/`TtsEnd`.
- `assistant://claude_code_event` — brain `Hello{world: "type|key=value|…"}`
  carriers (`speak_delta`, `turn_started`, `turn_completed`, …).
- `assistant://status`, `assistant://boot_log`, `assistant://diagnostics`,
  `assistant://silhouette_update`.

## File inventory (top level of `src/`)

```
main.tsx            — React entry (mounts <App/>)
App.tsx             — the only component: boot + wiring + heartbeat
App.test.ts         — regression test (forbids the parallel voice path)
diagnostics.ts      — console forwarding helpers
types.d.ts / vite-env.d.ts — ambient types
assets/manifest.json       — global companion manifest (active companion)
assets/companions/<id>/    — per-companion packages (manifest.json, voice.json, .vrm, animations/)
companion/          — renderer: SceneRoot + controllers + animations (see its README)
conversation/       — ConversationManager FSM + adapters + session manager (see its README)
src-tauri/          — Rust host (see its README)
```

## Data structures / types

Companion config types (`src/companion/types.ts`) describe the
`manifest.json` shape (avatar/stand/voice/animations/animationSet/
idleTunings/composition/mouseInfluence/stateGlow/bubble/conversation).
Conversation types (`src/conversation/types.ts`) describe the FSM states +
events + `ConversationConfig`.

## Dependencies

- **Depends on**: `@tauri-apps/api` (invoke/event), `react`, `three`,
  `@pixiv/three-vrm`, `zustand`, the Python brain (IPC), the companion
  asset packages.
- **Depended on by**: the user (it's the app).
- **External deps**: see `package.json` + `src-tauri/Cargo.toml`.

## Invariants & gotchas

- **App.tsx is the only component** and the only place the boot effects
  run. The boot effect (async) creates the SceneRoot + ConversationManager;
  a **separate effect wires the voice adapters only after `ready`** —
  Phase 6 fixed a race where `activeConversationManager` was read before
  the boot finished (adapters never wired, events dropped). Do not revert
  the `[ready]` gate.
- **`TauriEventBus` must implement `_attach`** so adapters receive events
  (Phase 6 fix; the old bus dropped every payload). See the conversation
  README.
- **The renderer is the single source of truth for state via the
  ConversationManager** — no parallel `App.tsx → SceneRoot.setState()`
  path (asserted by `App.test.ts`).
- **HMR caveat**: hot-reloading `App.tsx` re-evaluates module globals
  (`activeConversationManager` becomes null); a full WebView reload/restart
  is sometimes needed after edits.
- **`npm run tauri dev` spawns the brain** (via `supervisor.rs`); killing
  the shell kills the brain it spawned. The bridge auto-spawns from the
  brain.

## Common tasks

1. **Add a Tauri command**: implement in `src-tauri/src/commands.rs`,
   register in `main.rs` `invoke_handler!`, call via `invoke("…")` in the
   renderer.
2. **Add a companion**: create `assets/companions/<id>/` with a manifest +
   VRM + VRMA clips; set it active in `assets/manifest.json`. See
   `docs/COMPANION.md`.
3. **Change conversation behaviour**: edit `src/conversation/` (see its
   README) — the manager is the single source of truth.
4. **Change avatar behaviour**: edit `src/companion/` (see its README).

## Testing

```bash
cd apps/shell && npx vitest run      # 233 tests
cd apps/shell && npx tsc --noEmit    # typecheck
cd apps/shell && npx vite build      # renderer build
cd apps/shell/src-tauri && cargo check
```

Not covered: real WebAudio output, real VRM rendering (unit tests use
fakes/stubs).

## Cross-references

[Root README](../../README.md) · [System architecture](../../ARCHITECTURE.md) ·
[conversation](src/conversation/README.md) · [companion](src/companion/README.md) ·
[src-tauri](src-tauri/README.md) · [brain](../brain/README.md)
