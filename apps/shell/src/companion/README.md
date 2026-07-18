# Shell Companion Renderer (`apps/shell/src/companion`)

## Purpose

The three.js renderer: the `SceneRoot` composition root that owns the
avatar and all its controllers (AvatarController, StandController,
EffectsController, LightingController, MouseInteractionController,
AnimationController, SpeechBubbleController), the asset-driven
ConfigurationManager, the idle/animation pipeline, and the lip-sync
helpers. This is where "the avatar looks alive" happens.

It does NOT: run the conversation FSM (that's `../conversation`), talk to
the brain directly, or capture/play audio (WebAudio lives in the
conversation adapters).

## Public interface

The intended public surface (from `index.ts`) — App.tsx uses ONLY these:

- `SceneRoot` — composition root. Methods: `mount()`, `dispose()`,
  `setState(state: CompanionState)`, `hintIdleState(name)`,
  `setScale(scale)`, `onTtsStart(text)`, `onTtsEnd()`,
  `onTtsViseme(viseme)`, `onTtsAmplitude(amp)`, `getSpeechBubbleController()`.
- `ConfigurationManager` — `async create()`; loads the global manifest +
  active companion into a typed `CompanionPackage`.
- `Renderer` — thin three.js wrapper (`start()`, `stop()`).
- `SpeechBubbleController` / `SpeechBubble` — the DOM bubble.
- Controllers: `AvatarController`, `StandController`, `EffectsController`,
  `LightingController`, `MouseInteractionController`, `AnimationController`.
- Behaviors: `IdleSystem`, `LayeredIdle`, `Scheduler`, `MicroBehaviors`.
- Animation: `AnimationMixerManager`, `VrmaLoader`.
- Lip sync: `phonemeToViseme`, `amplitudeFromPCM`, `decodePCM`.
- Types: `CompanionPackage`, `CompanionState`, `LayeredPose`, etc.

`CompanionState = "idle" | "listening" | "thinking" | "speaking" |
"error"` (plus future states).

## File inventory

```
index.ts                    — public surface (only SceneRoot/ConfigManager/Renderer/etc.)
SceneRoot.ts                — composition root + tick loop
Renderer.ts                 — thin three.js wrapper (canvas, DPR, silhouette publish)
ConfigurationManager.ts     — loads manifest.json + companion package
types.ts                    — CompanionPackage + all config/layer types
controllers/AnimationController.ts   — animation brain (mixer, idle SM, layered)
controllers/AvatarController.ts      — VRM bone/expression writer + mouth visemes
controllers/StandController.ts       — procedural stand fallback
controllers/EffectsController.ts     — glow/particles
controllers/LightingController.ts    — accent lights
controllers/MouseInteractionController.ts — gaze at cursor
controllers/SpeechBubbleController.ts     — bubble state
behaviors/IdleSystem.ts      — breathing/blink/head sway/eye drift
behaviors/IdleLayers.ts      — LayeredIdle procedural pose
behaviors/Scheduler.ts       — micro-action sequencer (blink/look/tilt/…)
behaviors/MicroBehaviors.ts  — expression/gesture library
animation/AnimationMixerManager.ts — THREE.AnimationMixer + VRMA clips + crossfade
animation/IdleStateMachine.ts      — weighted-random idle library + HOLD (Phase 6)
animation/VrmaLoader.ts            — .vrma clip loader
lipSync/LipSync.ts           — phoneme→viseme, decodePCM, amplitude
ui/SpeechBubble.tsx          — the DOM speech bubble
assets/companions/<id>/      — per-companion packages (manifest.json, .vrm, .vrma, voice.json)
```

## Data structures / types

- `CompanionPackage` — the fully-typed manifest: avatar, stand, voice,
  animations, animationSet (slots + idleLibrary), idleTunings, composition,
  mouseInfluence, stateGlow, bubble, conversation.
- `IdleStateMachineConfig` / `IdleState` — the idle library (states with
  clip pools + weights + durations + fade times). Talking states
  (`talking_relaxed`, `talking_happy`, …) are declared with `weight: 0`
  and are **held** while speaking (Phase 6 `holdState`/`releaseHold`).
- `LayeredPose` — the final additive pose (breath, head, eyes, mouth,
  expression weights) written by `applyLayeredPose`.

## Dependencies

- **Depends on**: `three`, `@pixiv/three-vrm`, `zustand` (state), the
  companion asset packages, `../conversation` (via App.tsx wiring).
- **Depended on by**: `App.tsx` (constructs + wires), the conversation
  adapters (AnimationAdapter, SpeechBubbleAdapter).
- **External deps**: three.js, three-vrm, zustand.

## Invariants & gotchas

- **No controller knows any other controller** beyond the typed output
  channels the `AnimationController` wires. Keep it that way.
- **`bodyOwnedByMixer` flag**: when a VRMA/base clip owns the body bones,
  the procedural layer must NOT touch the body (it would clobber the VRMA
  pose). `composePose` scales body channels by 0 when a clip is loaded.
- **`IdleStateMachine` HOLD** (Phase 6): while `holdState(name)` is set,
  the state never expires on its duration — the talking/listening/thinking
  animation is the PRIMARY motion, idle can't take over mid-sentence.
  `releaseHold()` resumes idle ticking. `hintIdleState` is a no-op while
  held.
- **Talking states are declared but have no `.vrma` files** in the default
  companion — they fall back to the pool's non-talking clip (e.g.
  `cool.vrma`). The HOLD is what keeps them visually distinct during
  speech.
- **Mouth is driven by visemes, not amplitude** (Phase 5.5): the avatar's
  mouth shape comes from `onTtsViseme` per ~20 ms frame. `onTtsAmplitude`
  is a legacy fallback.
- **`Renderer` caps DPR at 1.75** and publishes a silhouette mask for
  click-through (see src-tauri README).
- **Mouse gaze only engages inside `mouseInfluence.radiusPx`**; smoothing
  via `smoothingTauSec`.
- **The scene is a single tick loop**: `AnimationController.tick` drives
  scheduler → idle SM → mixer → layered → gaze → pose → avatar.
  Ordering matters; don't reorder without re-testing.
- **Companion assets are Vite-imported** and resolved by
  `ConfigurationManager`; missing `.vrma` files fall back gracefully (log +
  procedural).

## Common tasks

1. **Add a new idle animation state**: add an `IdleState` to the manifest
   `animationSet.idleLibrary`, drop a `.vrma` into the companion's
   `animations/`, and (for talking) reference `talking_*` so the
   ConversationManager's Speaking state holds it.
2. **Add a controller**: create `controllers/XController.ts`, wire it in
   `SceneRoot`'s tick loop, export from `index.ts`.
3. **Add an expression / mood**: extend `AvatarMood` + `moodExpressions`
   in the manifest + `AvatarController`.
4. **Change avatar scale presets**: `SCALE_DISTANCE_MULTIPLIER` in
   `types.ts` (used by `setScale`).

## Testing

There is no direct renderer unit suite (WebGL is not unit-tested); the
conversation tests exercise the adapters that wrap these controllers. Run
the full shell suite + manual visual verification:
`cd apps/shell && npx vitest run && npm run tauri dev`.

## Cross-references

[shell parent](../../README.md) · [Root README](../../../../README.md) ·
[System architecture](../../../../ARCHITECTURE.md) ·
[conversation](../conversation/README.md) · [companion docs](../../../../docs/COMPANION.md)
