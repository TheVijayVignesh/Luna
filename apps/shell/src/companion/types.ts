/**
 * Shared types for the companion module. Kept tiny and dependency-
 * free so every controller can import from here without dragging
 * in three.js or other large dependencies.
 */

/** The five states the companion can be in. These are the
 *  same names the brain uses for voice + reasoning phases. */
export type CompanionState =
  | "idle"
  | "listening"
  | "thinking"
  | "speaking"
  | "error";

/** Avatar mood — drives the expression manager. Subset of
 *  CompanionState where mood != "thinking"/"speaking" produces
 *  the same neutral expression; we keep mood and state separate
 *  so the AnimationController can compose them. */
export type AvatarMood = "neutral" | "listening" | "thinking" | "happy" | "sad";

/** Logical size presets. The renderer maps this to a camera
 *  distance multiplier so the avatar appears closer (large)
 *  or further (tiny) without rescaling the model itself. */
export type CompanionScale = "tiny" | "small" | "medium" | "large";

/** Camera distance multiplier per scale preset. < 1 = closer
 *  = appears larger; > 1 = further = appears smaller. */
export const SCALE_DISTANCE_MULTIPLIER: Record<CompanionScale, number> = {
  tiny: 1.55,
  small: 1.25,
  medium: 1.0,
  large: 0.75,
};

/** Per-avatar config block (read from the companion manifest). */
export interface CompanionAvatarConfig {
  /** Filename relative to the companion folder. */
  model: string;
  /** Uniform scale applied to the loaded VRM root. */
  scale: number;
  /** World-space Y offset to centre the avatar on the stand. */
  offsetY: number;
  /** Yaw rotation applied to the VRM root (radians). Most
   *  VRoid models face the camera in their default export,
   *  but a few (notably some older samples) face the opposite
   *  direction. Set to π to flip the avatar 180°. */
  rotationY: number;
  /** Map of semantic expression names → VRM expression names.
   *  Models with non-standard expression sets can override
   *  individual keys; missing keys fall back to the defaults
   *  in `AvatarController`. */
  expressionMap: Record<string, string>;
  /** Per-mood expression blends. Keys are AvatarMood values,
   *  values are { expressionName: weight } maps. */
  moodExpressions: Partial<Record<AvatarMood, Record<string, number>>>;
  /** Generic T-pose correction. Applies a Z rotation to the
   *  left and right shoulder bones (in radians) so the arms
   *  come down from a T-pose to a relaxed position. Set to
   *  0 to disable (e.g. if the avatar already has a non-T-pose
   *  rest pose). ~0.4 is a good starting value. The
   *  correction is applied at load time only; live pose
   *  animation does not touch the shoulder bones. */
  restPoseShoulderRotation: number;
}

/** How the stand is anchored vertically:
 *   "bottom" (default) — the stand's bottom lands at y=0; the
 *     avatar's feet sit on top of the stand.
 *   "top" — the stand's top lands at y=0; the avatar's feet
 *     land at the stand's top. Used for floating-island stands
 *     whose lower rock should hang below the visible window. */
export type StandAnchor = "bottom" | "top";

/** Per-stand config block. */
export interface CompanionStandConfig {
  /** Optional GLB filename relative to the companion folder.
   *  If absent, the renderer uses the procedural fallback. */
  model?: string;
  /** Identifier of the procedural fallback to use when the GLB
   *  is missing or fails to load. */
  fallback: string;
  /** Uniform scale on the stand root. */
  scale: number;
  /** Default glow color (hex string). */
  defaultGlowColor: string;
  /** Optional Y offset applied to the stand after anchoring.
   *  Negative values sink the stand (e.g. -0.5 moves it half a
   *  unit down); positive values raise it. */
  offsetY: number;
  /** Which point of the stand's bounding box lands at world
   *  y=0. Defaults to "bottom". See [`StandAnchor`]. */
  anchor: StandAnchor;
}

/** Per-voice config block. Read by the brain's TTS dispatcher. */
export interface CompanionVoiceConfig {
  defaultVoice: string;
  defaultSpeed: number;
  pitch: number;
}

/** Idle / micro-behavior timing. */
export interface CompanionAnimationConfig {
  microBehaviorIntervalMs: { min: number; max: number };
  idle: {
    breathPeriodSec: number;
    blinkRatePerMin: number;
    eyeDriftRangeX: number;
    eyeDriftRangeY: number;
    headSwayAmplitude: number;
  };
}

/** Per-state procedural idle tunings, indexed by state. */
export type CompanionIdleLayerTunings = {
  [K in CompanionState]: IdleLayerTuning;
};

/** Per-companion animation set declaration. The renderer reads
 *  this to know which VRMA clips live in the companion folder. */
export interface CompanionAnimationSetConfig {
  /** Filename (relative to companion folder) of the looping base
   *  idle VRMA. Optional. When present, the mixer drives the
   *  body from this clip and procedural idle runs only on the
   *  eye / face. When absent, the procedural LayeredIdle drives
   *  the full body. */
  baseClip?: string;
  /** Filename of an explicit blink VRMA. Optional. If absent,
   *  the procedural blink always drives the blink expression. */
  blinkClip?: string;
  /** Filename of a wave VRMA. Optional. The scheduler can fire
   *  a wave action and the overlay crossfades in this clip. */
  waveClip?: string;
  /** Filename of a thinking VRMA. Optional. The scheduler can
   *  crossfade to a "thinking" overlay while the avatar is in
   *  the thinking state. */
  thinkingClip?: string;
  /** How fast the base clip plays. 1.0 = normal. */
  baseSpeed: number;
  /** How fast overlay clips play. 1.0 = normal. */
  overlaySpeed: number;
  /** Default crossfade duration (seconds) when entering an
   *  overlay or returning to base. */
  defaultCrossfadeSec: number;
  /** Idle library declaration. When present, the AnimationController
   *  drives the body from a state machine that randomly selects
   *  between multiple VRMAs in this library, crossfading smoothly
   *  between them. The result feels like a living character rather
   *  than a single looping animation.
   *
   *  Each entry maps a "state" name to a pool of clip filenames,
   *  a duration range, a probability weight, and crossfade
   *  durations. The state machine picks the next state by
   *  weighted random selection (excluding the current state)
   *  whenever the current state expires.
   *
   *  Recommended weights (sum to 1.0):
   *    - relaxed:        0.70-0.80  (long, calm standing)
   *    - look_around:    0.10-0.15  (head turns, glances)
   *    - weight_shift:   0.05-0.10  (subtle weight redistribution)
   *    - thinking:       0.03-0.05  (rare, contemplative)
   *    - stretch:        0.02-0.03  (rare, expressive)
   *    - cute_personality: 0.02-0.05 (rare, charming)
   *
   *  When `idleLibrary` is present, it supersedes `baseClip` —
   *  the state machine drives the body. `baseClip` is still
   *  honoured for backward compatibility when `idleLibrary` is
   *  absent. */
  idleLibrary?: IdleStateMachineConfig;
}

/** One state in the idle state machine. */
export interface IdleState {
  /** Human-readable name (e.g. "relaxed", "look_around"). Used
   *  for logs and for the (future) external state hint API. */
  name: string;
  /** Pool of VRMA filenames relative to the companion folder.
   *  The state machine picks one at random on entry. The clip
   *  plays on loop until the state expires. */
  clips: string[];
  /** How long the state plays before transitioning to another.
   *  Random uniform between [min, max]. The longer the state,
   *  the less the user notices the looping. */
  durationSec: [number, number];
  /** Probability weight (0..1). The next state is picked by
   *  weighted random selection over all states (excluding the
   *  current one). */
  weight: number;
  /** How long the crossfade IN takes (seconds). 0.6-1.0 reads
   *  as natural for a full-body transition. */
  fadeInSec: number;
  /** How long the crossfade OUT takes (seconds). Symmetric with
   *  fadeInSec is usually fine. */
  fadeOutSec: number;
  /** Optional playback speed multiplier for the clips in this
   *  state. 1.0 = normal. Rare to override. */
  speed?: number;
}

/** The state machine config — declared in the companion manifest
 *  under `animationSet.idleLibrary`. */
export interface IdleStateMachineConfig {
  /** Name of the initial state. Must match one of the entries
   *  in `states`. Default if omitted: the first state. */
  initialState?: string;
  /** Default crossfade duration if a state doesn't specify
   *  its own fadeInSec / fadeOutSec. */
  defaultCrossfadeSec?: number;
  /** The pool of states. */
  states: IdleState[];
}

/** Mouse-gaze influence. */
export interface CompanionMouseConfig {
  /** Pixels around the panel where the mouse is "close enough"
   *  to influence the avatar's gaze. */
  radiusPx: number;
  /** Cursor must move at least this many pixels before we
   *  recompute the gaze target. */
  deadZonePx: number;
  headYawMax: number;
  headPitchMax: number;
  eyeYawMax: number;
  eyePitchMax: number;
  /** Exponential smoothing time-constant (s). Lower = snappier,
   *  higher = more languid. 0.4 ≈ a quarter-second glide. */
  smoothingTauSec: number;
}

/** State-coloured glow beneath the stand. */
export interface StateGlowConfig {
  color: string;
  intensity: number;
}

export interface CompanionStateGlowConfig {
  idle: StateGlowConfig;
  listening: StateGlowConfig;
  thinking: StateGlowConfig;
  speaking: StateGlowConfig;
  error: StateGlowConfig;
}

export interface CompanionBubbleConfig {
  fadeInMs: number;
  fadeOutMs: number;
  maxChars: number;
  maxLifetimeMs: number;
}

/** The fully-resolved companion package. All paths are
 *  resolved to absolute URLs at load time. */
export interface CompanionPackage {
  /** Folder id (matches the folder name). */
  id: string;
  displayName: string;
  version: string;
  description?: string;
  /** Logical size preset; the renderer maps this to a camera
   *  distance. Defaults to "medium" if the manifest omits it. */
  scale: CompanionScale;
  /** Absolute URL to the avatar model (Vite `?url` import result). */
  avatarModelUrl: string;
  /** Absolute URL to the stand GLB, or null if the companion
   *  uses a procedural stand. */
  standModelUrl: string | null;
  /** The avatar + stand configs. */
  avatar: CompanionAvatarConfig;
  stand: CompanionStandConfig;
  voice: CompanionVoiceConfig;
  animations: CompanionAnimationConfig;
  /** Animation-set declaration (VRMA file references). Optional —
   *  the renderer falls back to fully-procedural when omitted. */
  animationSet: CompanionAnimationSetConfig;
  /** Resolved animation set — built by ConfigurationManager. */
  resolvedAnimationSet: CompanionAnimationSet;
  /** Per-state procedural tunings. */
  idleTunings: CompanionIdleLayerTunings;
  /** Composition config (camera framing). */
  composition: CompositionConfig;
  mouse: CompanionMouseConfig;
  stateGlow: CompanionStateGlowConfig;
  bubble: CompanionBubbleConfig;
  /** Optional Phase 5 conversation config. The renderer
   *  ignores it; the ConversationManager reads it. The
   *  type is intentionally loose (the manager has its own
   *  defaults) so a manifest can ship without the block
   *  and the companion still boots. */
  conversation?: Record<string, unknown>;
  /** Optional portraits for a future companion-switcher UI. */
  portraitUrl: string | null;
  thumbnailUrl: string | null;
}

/** Top-level manifest selecting the active companion. */
export interface GlobalManifest {
  version: number;
  activeCompanion: string;
  available: string[];
}

/** A user-facing pose offset the AnimationController emits each
 *  frame. All values are absolute (additive) — the AvatarController
 *  applies them on top of the VRM rest pose.
 *
 *  Bone targets (chest/upperChest/neck/hip) drive skeletal motion
 *  via direct bone manipulation. The head bone handles eye gaze
 *  direction and blink. The hip bone handles weight shift. */
export interface AvatarPose {
  headPitch: number;
  headYaw: number;
  headRoll: number;
  eyeX: number;
  eyeY: number;
  blink: number;
  /** Chest breathing: 1.0 = rest, 1.018 ≈ peak inhale.
   *  Drives XZ scale of the chest bone for natural ribcage expansion. */
  breathRatio: number;
  /** Weight shift: hip roll (radians). Positive = lean right,
   *  negative = lean left. Range ±0.05 rad. */
  hipRoll: number;
  /** Upper chest micro-rotation: pitch (radians). Adds a tiny
   *  forward/back tilt on top of head pitch. */
  upperChestPitch: number;
  /** Upper chest micro-rotation: yaw (radians). Adds a tiny
   *  left/right tilt on top of head yaw. */
  upperChestYaw: number;
  /** Neck micro-adjustment: pitch (radians). */
  neckPitch: number;
  /** Arm sway: additive Z rotation on upper arm bones.
   *  Positive = arms sway slightly outward. */
  armSway: number;
}

/** Per-frame idle blend output.
 *
 * Produces layered skeletal motion for natural presence:
 *   - breathRatio: chest XZ scale (1.018 = peak inhale)
 *   - hipRoll: hip bone Z rotation (weight shift)
 *   - upperChestYaw/Pitch: tiny chest sway
 *   - armSway: subtle arm Z rotation
 *   - headSway/Pitch: head movement
 *   - eyeShiftX/Y: gaze drift
 *   - blink: 0..1 Gaussian blink state
 *
 * All motions are independent slow oscillators — no visible looping. */
export interface IdleBlend {
  /** Chest XZ scale: 1.0 = rest, 1.018 = peak inhale.
   *  Applied to the chest/upper chest bones. */
  breathRatio: number;
  /** Hip bone roll (radians). Positive = lean right. */
  hipRoll: number;
  /** Upper chest bone yaw (radians). */
  upperChestYaw: number;
  /** Upper chest bone pitch (radians). */
  upperChestPitch: number;
  /** Arm sway: additive Z rotation on upper arm bones. */
  armSway: number;
  /** Blink: 0 = eyes open, 1 = fully closed (Gaussian curve). */
  blink: number;
  /** Head bone yaw sway (radians). */
  headSway: number;
  /** Head bone pitch: base pitch + neck micro-movement (radians). */
  headPitch: number;
  /** Legacy alias for hipRoll — kept so AnimationController
   *  can still compose weightShift if needed. */
  weightShift: number;
  /** Horizontal eye drift (normalised -1..1). */
  eyeShiftX: number;
  /** Vertical eye drift (normalised -1..1). */
  eyeShiftY: number;
}

/**
 * ============================================================================
 * Layered Animation Architecture (Phase 4 visual polish)
 * ============================================================================
 *
 * Companion animations are composed from independent layers so nothing
 * looks procedural or pendulum-like. Layers combine additively; the renderer
 * doesn't care which are VRMA clips vs procedural oscillators — both produce
 * per-frame pose offsets that the AvatarController applies to the VRM.
 *
 *   Base layer:      standing VRMA clip (or procedural LayeredIdle fallback).
 *   Overlay actions: short one-shot clips (wave, head-tilt, blink), with
 *                    attack/hold/release envelope and weight crossfade.
 *   Fine motion:     procedural micro layers (eye saccade, blink, weight
 *                    shift) that always run regardless of base source.
 *   Gaze:            mouse-gaze influence on top of everything.
 *
 * Each layer declares which avatar bones it owns, so a base VRMA that
 * drives the chest can disable the procedural chest breathing without
 * disabling the eye saccade (which writes to eye bones the base clip
 * doesn't touch).
 */

/** Set of named actions the companion can perform.
 *  The `base` slot is the looping idle (or the idleLibrary-driven
 *  current state); the others are one-shots that the Scheduler
 *  triggers at irregular intervals. Idle-library VRMAs are
 *  registered as `idle_<name>` slots (see [`IdleSlotName`]). */
export type AnimationSlotName =
  | "base"        // looping idle, drives body bones
  | "blink"       // optional explicit blink clip (procedural fallback always works)
  | "look"        // quick head/eye glance
  | "head_tilt"   // tiny head tilt
  | "weight_shift"// subtle weight redistribution
  | "expression"  // micro facial expression
  | "wave"        // arm wave
  | "thinking"    // look up + away
  | "custom"      // reserved for future extension
  | IdleSlotName; // any `idle_*` slot from the idle library

/** Idle library slot names. Each VRMA in the companion's
 *  `animationSet.idleLibrary` gets registered as one of these.
 *  The state machine crossfades between them. The names below
 *  are the canonical set we use today; the `idle_${string}`
 *  template literal lets the companion manifest add new ones. */
export type IdleSlotName = `idle_${string}`;

/** One slot in the animation set. Either points to a VRMA URL
 *  (preferred) or uses the procedural fallback. The slot's
 *  `mixWeight` and `loop` config drives how the mixer uses it. */
export interface AnimationSlot {
  /** Filename relative to the companion folder
   *  (e.g. "animations/idle.vrma"). Optional — when omitted
   *  the renderer uses the procedural fallback for that slot. */
  vrma?: string;
  /** Mix weight (0..1). The base slot defaults to 1.0; one-shots
   *  default to 0.0 and the scheduler ramps them up/down. */
  mixWeight: number;
  /** Whether the clip should loop. Base clips loop; one-shots don't. */
  loop: boolean;
  /** Crossfade duration in seconds when entering or leaving this slot. */
  crossfadeSec: number;
  /** Playback speed multiplier. 1.0 = normal, 0.5 = half speed. */
  speed: number;
  /** Resolved URL — set by ConfigurationManager at load time. */
  resolvedUrl: string | null;
}

/** Full animation set for one companion. */
export interface CompanionAnimationSet {
  /** Available named slots. The renderer iterates this map when
   *  scheduling actions. Idle-library VRMAs appear as
   *  `idle_<name>` slots alongside the legacy `base`/`wave`/
   *  `thinking` slots. */
  slots: Partial<Record<AnimationSlotName, AnimationSlot>>;
  /** Whether any VRMA base clip is available (legacy `base`
   *  OR any idle-library clip). */
  hasBaseClip: boolean;
  /** The resolved idle library config (if the companion declared
   *  one). Drives the IdleStateMachine. */
  idleLibrary: IdleStateMachineConfig | null;
}

/** Per-state procedural idle tunings. These layer on top of the
 *  base/overlay mix. */
export interface IdleLayerTuning {
  breathPeriodSec: number;
  breathAmplitude: number;     // chest XZ scale magnitude
  blinkRatePerMin: number;
  blinkDurationMs: number;
  eyeDriftRangeX: number;
  eyeDriftRangeY: number;
  eyeSaccadeMinMs: number;
  eyeSaccadeMaxMs: number;
  headDriftAmplitude: number;  // head Y/Z micro-motion
  weightShiftAmplitude: number; // hip roll amplitude
  weightShiftPeriodSec: number; // typical slow cycle
  armSwayAmplitude: number;
  shoulderSwayAmplitude: number; // clavicle micro-motion
  spineSwayAmplitude: number;    // spine micro-rotation
  microExpressionInterval: { minSec: number; maxSec: number };
  microExpressionAmplitude: number;
}

/** The per-frame layered pose. Used by the AvatarController to
 *  apply additive offsets after the VRMA mixer (if any) has
 *  written its base pose to the bones. */
export interface LayeredPose {
  // Skeletal — additive on top of base (VRMA or rest).
  breathRatio: number;       // 1.0 = rest, 1.018 = peak inhale
  spineRoll: number;         // spine Z rotation
  spineYaw: number;          // spine Y rotation
  hipRoll: number;           // hips Z rotation
  hipSway: number;           // hips Y rotation
  chestYaw: number;          // upperChest Y rotation
  chestPitch: number;        // upperChest X rotation
  leftShoulderYaw: number;   // leftShoulder Y rotation
  rightShoulderYaw: number;  // rightShoulder Y rotation
  leftArmSway: number;       // leftUpperArm Z rotation
  rightArmSway: number;      // rightUpperArm Z rotation
  leftWristFlex: number;     // leftHand X rotation
  rightWristFlex: number;    // rightHand X rotation
  neckPitch: number;         // neck X rotation
  neckYaw: number;           // neck Y rotation
  headPitch: number;         // head X rotation
  headYaw: number;           // head Y rotation
  headRoll: number;          // head Z rotation
  // Eye + face — always procedural (no base clip writes these).
  eyeX: number;              // eye Y rotation
  eyeY: number;              // eye X rotation
  blink: number;             // 0..1 (drives blink expression)
  mouthOpen: number;         // 0..1 (drives mouth expressions)
  // Expression intensities (for the expression manager).
  expressionHappy: number;
  expressionRelaxed: number;
  expressionSurprised: number;
}

/** Per-frame scheduler event. The Scheduler decides which
 *  micro-action to trigger; the AnimationController maps
 *  that to either an overlay VRMA or a procedural pose. */
export type SchedulerEvent =
  | { type: "blink" }
  | { type: "look"; x: number; y: number; durationMs: number }
  | { type: "head_tilt"; roll: number; durationMs: number }
  | { type: "weight_shift"; side: "left" | "right"; durationMs: number }
  | { type: "expression"; kind: "smile" | "widen" | "soften"; durationMs: number }
  | { type: "wave"; hand: "left" | "right"; durationMs: number }
  | { type: "idle_pause" };  // do nothing for a while

/** Composition config for the camera fit. */
export interface CompositionConfig {
  /** World-Y translation applied to the entire scene root so
   *  the floating island fits inside the window. Positive = up.
   *  Default 0.32. */
  compositionOffsetY: number;
  /** Stand portion included in the frame height. 0 = none,
   *  1 = full stand. Default 0.95. */
  standFrameCoverage: number;
  /** Stand portion included below the avatar. 0 = none,
   *  1 = equal to above. Default 1.0. */
  standBelowCoverage: number;
}
