# Desktop Companion — renderer + asset architecture

The renderer is a thin three.js wrapper. Everything interesting
lives in **companion controllers** that the renderer composes
into a scene.

## Scene graph

```
Scene                          (THREE.Scene)
└── sceneRoot                  (the composition root)
    ├── Lights                 (LightingController)
    ├── Stand                  (StandController)
    ├── Avatar                 (AvatarController)
    └── Effects                (EffectsController — state glow, etc.)

DOM
└── <SpeechBubble/>            (SpeechBubbleController + ui/SpeechBubble)
```

The renderer knows nothing about avatars, stands, or any other
controller. The SceneRoot is the only place that knows all
of them; it is the single owner of the wiring.

## Companion package

A companion is a self-contained folder under
`apps/shell/src/assets/companions/<id>/`. The global manifest
(`assets/manifest.json`) only picks one active companion.

```
assets/
├── manifest.json                 # { "activeCompanion": "fantasy_mage" }
└── companions/
    └── fantasy_mage/             # the active companion
        ├── manifest.json         # avatar/stand/voice/animations/state-glow
        ├── avatar.vrm            # the VRM
        ├── stand.glb             # (optional) custom stand
        ├── voice.json            # TTS voice preferences
        ├── animations/
        │   └── micro_behaviors.json  # (optional) per-companion micro-behaviors
        ├── portrait.png          # (optional) UI portraits
        └── thumbnail.png         # (optional)
```

### Manifest schema

```jsonc
{
  "id": "fantasy_mage",
  "displayName": "Fantasy Mage",
  "version": "1.0.0",

  "scale": "medium",  // tiny | small | medium | large (camera distance)

  "avatar": {
    "model": "avatar.vrm",       // filename relative to the companion folder
    "scale": 1.0,                // uniform scale on the VRM root
    "offsetY": 0.0,              // world-space Y offset to centre the avatar
    "rotationY": 0.0,            // yaw rotation (rad). 3.14 = 180° for models facing away
    "restPoseShoulderRotation": 0.0,  // T-pose correction; 0.4-0.7 brings arms down
    "expressionMap": {            // semantic → VRM expression name
      "blink": "blink",
      "mouth_aa": "a",            // VRM 0.x "A" / VRM 1.x "aa" — pick what the model exposes
      "happy": "joy",             // VRM 0.x "Joy" / VRM 1.x "happy"
      "sad": "sorrow",            // VRM 0.x "Sorrow" / VRM 1.x "sad"
      "relaxed": "fun",           // no direct "relaxed" in most VRM models; pick the closest
      "neutral": "neutral"
    },
    "moodExpressions": {          // AvatarMood → { semantic: weight }
      "listening": { "relaxed": 0.35 },
      "thinking":  { "relaxed": 0.4 },
      "happy":     { "happy":   1.0 },
      "sad":       { "sad":     0.7 }
    }
  },

  "stand": {
    "model": "island_platform.glb",  // optional; falls back to "fallback" if missing
    "fallback": "procedural_rune",   // procedural stand when GLB is absent
    "scale": 1.0,
    "defaultGlowColor": "#7af6ff",
    "offsetY": 0.0,                  // world-space Y offset after anchoring
    "anchor": "top"                  // "top" for floating islands, "bottom" for pedestals
  },

  "voice": {
    "defaultVoice": "af_heart",
    "defaultSpeed": 1.0,
    "pitch": 0
  },

  "animations": {
    "microBehaviorIntervalMs": { "min": 20000, "max": 60000 },
    "idle": {
      "breathPeriodSec": 3.5,
      "blinkRatePerMin": 8,
      "eyeDriftRangeX": 0.2,
      "eyeDriftRangeY": 0.15,
      "headSwayAmplitude": 0.04
    }
  },

  "mouseInfluence": {
    "radiusPx": 220,
    "deadZonePx": 6,
    "headYawMax": 0.18,
    "headPitchMax": 0.12,
    "eyeYawMax": 0.18,
    "eyePitchMax": 0.15,
    "smoothingTauSec": 0.4
  },

  "stateGlow": {
    "idle":      { "color": "#000000", "intensity": 0.0 },
    "listening": { "color": "#7af6ff", "intensity": 0.55 },
    "thinking":  { "color": "#b088ff", "intensity": 0.55 },
    "speaking":  { "color": "#ffb78a", "intensity": 0.45 },  // warm while speaking
    "error":     { "color": "#ff6b8a", "intensity": 0.7 }
  },

  "bubble": {
    "fadeInMs": 180,
    "fadeOutMs": 600,
    "maxChars": 96,
    "maxLifetimeMs": 30000
  }
}
```

All paths inside a manifest are resolved relative to the
companion folder. Vite's `import.meta.glob` is used to
enumerate the companion folder at build time so dropping a
new VRM/GLB requires no code change.

## ConfigurationManager

`companion/ConfigurationManager.ts` is the single source of
truth for "which companion is currently displayed, and what
are its settings." The manager:

1. Loads the global manifest.
2. Resolves every companion's manifest (each is a separate
   `?url` import resolved by Vite).
3. Validates that the active companion id exists in the
   available list.
4. Returns a fully-typed `CompanionPackage` with absolute
   URLs and resolved config.

```ts
const mgr = await ConfigurationManager.create();
const pkg = mgr.getActiveCompanion();
pkg.avatarModelUrl;   // string — URL to avatar.vrm
pkg.standModelUrl;    // string | null
pkg.avatar.scale;     // 1.0
pkg.bubble.fadeInMs;  // 180
```

Swapping companions at runtime:

```ts
await sceneRoot.setActiveCompanion("shrine_maiden");
```

The SceneRoot tears down the old controllers, constructs new
ones from the new config, and re-attaches them. The Renderer
does not need to be re-created.

## Controllers

| Controller | Responsibility | Owned 3D root | Output |
|---|---|---|---|
| `AvatarController` | load VRM, expose pose API | `root: THREE.Group` | `applyPose(...)` |
| `StandController`  | load stand GLB / procedural + contact shadow | `root: THREE.Group` | mesh + shadow disc |
| `LightingController` | hemi + key + fill + rim + state accent | `root: THREE.Group` | lights only |
| `EffectsController` | state glow disc | `root: THREE.Group` | `setState(...)`, `tick(...)` |
| `MouseInteractionController` | track cursor, compute gaze | none (DOM) | `tick(...) → GazeTarget` |
| `AnimationController` | idle + micro-behaviors + state | none (composes the above) | `tick(...)` |
| `SpeechBubbleController` | bubble state | none (DOM) | `show(text)`, `hide()` |

The Renderer is a single-purpose class — it owns the
WebGLRenderer, the Scene, the Camera, the RAF loop, the resize
+ context-loss wiring, and the silhouette publish. It exposes
`onTick(cb)` so the SceneRoot can register a single
AnimationController tick callback. The renderer never imports
a controller directly.

## Idle + micro-behavior system

- `IdleSystem` produces a smoothed `IdleBlend` per frame
  (breathing, blink, head sway, eye drift). Targets change
  with the avatar's state (idle / listening / thinking /
  speaking / error).
- `MicroBehaviors` is a library of small gestures (look
  left, look at cursor, blink twice, smile, head tilt, look
  down, …). Every 20-60 s the AnimationController picks one
  at random and layers it on top of the idle blend.
- `MouseInteractionController` adds a soft gaze offset when
  the cursor is near the panel.
- `AnimationController.composePose(...)` blends all three
  sources and pushes the final `AvatarPose` into the
  `AvatarController`.

## State → visual signal

Every state drives three independent visual channels:

| State | Stand glow | Accent light | Mood expression |
|---|---|---|---|
| `idle` | (none) | (off) | neutral |
| `listening` | cyan, 0.55 | cyan, 0.7 | relaxed 0.3 |
| `thinking` | purple, 0.55 | purple, 0.7 | relaxed 0.4 |
| `speaking` | (none) | (off) | happy |
| `error` | red, 0.7 | red, 0.7 | sad 0.7 |

The avatar never "labels" the state. The cyan glow, the
shifted posture, and the soft expression changes are the
only signals.

## Speech bubble

DOM-only, layered on top of the canvas. The
`SpeechBubbleController` is the state owner; the
`ui/SpeechBubble` React component subscribes to it and
renders the bubble. CSS (`styles/tailwind.css`) gives the
bubble its rounded, semi-transparent, two-line-max look.
A safety timer auto-hides the bubble after
`maxLifetimeMs` in case the TTS engine never fires TtsEnd.

## Stand: anchor + offsetY

Floating-island stands want their lower rocks to hang below
the visible window; pedestal stands want their top at the
avatar's feet. Both are supported by two config fields:

```jsonc
"stand": {
  "model": "island_platform.glb",
  "fallback": "procedural_rune",
  "scale": 1.0,
  "defaultGlowColor": "#7af6ff",
  "offsetY": 0.0,        // world-space Y offset (negative sinks)
  "anchor": "top"         // "bottom" | "top"
}
```

`anchor: "top"` places the stand's bounding-box *max* Y at
world y=0 (avatar's feet land on the top platform; lower
geometry hangs below the visible window). `anchor: "bottom"`
is the default and places the stand's *min* Y at world y=0.

## Stand: contact shadow

A soft radial dark disc is built into the StandController
at y=0.0005 in stand-local space. It blends with the state
glow disc (y=0.002) so the glow appears to come from beneath
the avatar without z-fighting the shadow. No real shadow
maps — the disc is a `ShaderMaterial` with a Gaussian alpha
falloff. Renders before the glow disc (`renderOrder = -2`
vs `-1`).

## Avatar: rotation + rest-pose correction

Two config-driven transforms handle the two most common
export issues with VRoid models:

- `avatar.rotationY` (radians) — yaw rotation on the VRM
  root. VRoid Hub models are typically exported facing
  the camera, but a few (notably older beta samples) face
  the opposite direction. Set `rotationY: 3.14159265` to
  flip the avatar 180°.

- `avatar.restPoseShoulderRotation` (radians) — a generic
  T-pose correction applied at load time. Most VRoid
  models are exported in T-pose (arms extended
  horizontally); this rotates the standard VRM
  `leftShoulder` and `rightShoulder` bones around their
  local Z axis by `±angle` so the arms come down to a
  relaxed position. The upper arm bones get a smaller
  follow-up rotation for natural inward tilt. The
  correction uses VRM-spec humanoid bone names, so it
  works on both VRM 0.x and 1.0 with no model-specific
  code. A value of 0.4-0.7 typically looks right; set to
  0 to disable (e.g. for non-T-pose rest models).

Both transforms are applied once in `AvatarController.load()`
and persist across frames because the live pose animation
only touches the head and eye bones, not the shoulders.

## Window

Borderless, transparent, always-on-top, per-pixel alpha.
The Tauri `main` window is sized 320×460 (the avatar + stand
fit comfortably with the speech bubble in the top-centre).
Default position: bottom-right of the primary monitor with a
24-px margin; the position persists to `~/.assistant/` and
restores on the next launch, clamped to the current monitor
layout.

The Rust panel drops the Phase 4.4 rounded-corner mask and
vibrancy entirely — the redesign is per-pixel transparent so
the avatar is the only visible UI.

## Layered animation architecture (Phase 4 visual polish)

The companion's idle motion is built from independent
additive layers so nothing reads as procedural or pendulum-like.
A single looping sinusoid has been replaced with a system
that combines a base animation (VRMA if available, otherwise
a fully procedural fallback) with a scheduler that fires
short organic micro-events at irregular intervals.

### Pipeline

```
                  ┌──────────────────────────────────────────────┐
                  │  Scheduler                                    │
                  │  - queues micro-events at irregular times     │
                  │  - state-aware (idle / listening / …)         │
                  └─────────────────┬────────────────────────────┘
                                    │ SchedulerEvent
                                    ▼
┌─────────────────────┐   ┌──────────────────────┐   ┌────────────────────┐
│ AnimationMixer      │   │  LayeredIdle          │   │  Mouse gaze        │
│ (THREE.Mixer)       │   │  (procedural layers)  │   │  (smoothed target) │
│  base VRMA clip     │   │   breath, hip, head,  │   │                    │
│  + overlay one-shots│   │   eye, blink, wrist,  │   │                    │
│                     │   │   shoulder, spine     │   │                    │
└──────────┬──────────┘   └──────────┬──────────────┘   └─────────┬──────────┘
           │                        │                             │
           └────────────┬───────────┴─────────────────────────────┘
                        ▼
                 AvatarController.applyLayeredPose(pose)
                        ▼
                   VRM humanoid bones + expression manager
```

### Procedural layers (LayeredIdle)

The `LayeredIdle` system drives these independent channels,
each on its own slow oscillator so the composite never falls
into a visible loop:

1. **Breath** — chest XZ scale (1.0 = rest, ~1.018 = peak).
2. **Weight shift** — slow hip roll + sway with side-bias flip.
3. **Spine** — micro-rotation on spine/chest/upperChest.
4. **Shoulders** — clavicle micro-rotation.
5. **Arms** — symmetric sway on the upper arms.
6. **Wrists** — micro flexion (imperceptible unless stared at).
7. **Neck** — small pitch/yaw independent of head.
8. **Head** — micro sway + pitch + roll + slow drift.
9. **Eyes** — saccade-style drift with smooth lerp.
10. **Blink** — Gaussian envelope with variable interval; can
    be forced to double-blink by the scheduler.
11. **Mouth** — smoothed TTS-driven value.
12. **Micro-expressions** — random tiny mood adjustments
    (smile / widen / soften).

Each layer has its own period; periods are jittered and not
aligned to any common multiple so the composite never
loops visibly. Per-state tunings (breath rate, blink rate,
expression amplitude, …) ramp smoothly on state change.

### VRMA support

`@pixiv/three-vrm-animation` is integrated via a single
`GLTFLoader` pre-registered with both `VRMLoaderPlugin` and
`VRMAnimationLoaderPlugin`. A companion manifest can declare
VRMA filenames in its `animationSet` block; the
`ConfigurationManager` resolves them and the
`AnimationMixerManager` builds `THREE.AnimationAction`s
bound to the loaded VRM.

When a base clip is loaded, it drives the body bones
(hips/spine/chest/head/arms) and the procedural breath is
automatically suppressed (the base clip owns the chest scale).
The eye bones, blink expression, and micro-expressions stay
procedural because base clips typically don't touch those
channels.

When no base clip is provided, the procedural `LayeredIdle`
drives the full body.

### Scheduler

`Scheduler` produces a *sequence* of micro-actions so the
companion never feels scripted:

- After 1.5–4 s: blink
- After 2–4 s: small "look" (eye + head glance)
- After 4–9 s: head tilt or weight shift
- After 5–7 s: blink again
- After 5–12 s: micro-expression (smile / widen / soften)
- Occasionally: wave (every 15–40 s)
- Sometimes: longer quiet gaps (idle_pause)

The scheduler is state-aware — in "speaking" it suppresses
non-essential events so lip-sync isn't competing; in
"thinking" the rhythm is slower and biased toward "look"
events that suggest contemplation.

### Smooth blending

All crossfades go through the `AnimationMixerManager`'s
attack/hold/release envelope. A one-shot overlay fades in
over ~0.25 s, plays once, and fades out over ~0.30 s. The
procedural LayeredIdle applies a parallel envelope (30%
attack / 40% hold / 30% release) so VRMA and procedural
overlays line up.

### Composition

The camera fit (SceneRoot.fitCamera) now includes the full
floating island in the frame. The composition offset
(`compositionOffsetY` in the manifest, default 0.32) lifts
the entire scene root so the island's underside is visible
without clipping the avatar's head. `standFrameCoverage` /
`standBelowCoverage` control how much of the island depth
is in the frame.

### Adding a new companion with VRMA motion

1. Drop a `.vrm` and any `.vrma` files into a new folder
   under `apps/shell/src/assets/companions/<id>/`.
2. Add the `animationSet` block to the manifest pointing
   at the `.vrma` filenames. Missing files automatically
   fall back to procedural motion.
3. Add the companion id to `assets/manifest.json`'s
   `available` list (and set as `activeCompanion` if you
   want it to be the default).
4. No code changes required — `ConfigurationManager`
   picks the new companion up via `import.meta.glob`.
