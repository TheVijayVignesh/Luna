/**
 * Companion module — public surface. Re-exports the classes
 * and types the App.tsx wires together. The internal layout
 * (controllers/, behaviors/, lipSync/, ui/, animation/) is an
 * implementation detail; only the SceneRoot, ConfigurationManager,
 * Renderer, and SpeechBubble are intended to be used directly
 * by the rest of the app.
 */

export { SceneRoot } from "./SceneRoot";
export { ConfigurationManager } from "./ConfigurationManager";
export { Renderer, type RendererOptions } from "./Renderer";

export { SpeechBubbleController } from "./controllers/SpeechBubbleController";
export { SpeechBubble } from "./ui/SpeechBubble";
export { AvatarController } from "./controllers/AvatarController";
export { StandController } from "./controllers/StandController";
export { EffectsController } from "./controllers/EffectsController";
export { LightingController } from "./controllers/LightingController";
export { MouseInteractionController } from "./controllers/MouseInteractionController";
export { AnimationController } from "./controllers/AnimationController";

// Behaviors.
export { IdleSystem } from "./behaviors/IdleSystem";
export { LayeredIdle } from "./behaviors/IdleLayers";
export { Scheduler } from "./behaviors/Scheduler";
export {
  MICRO_BEHAVIORS,
  pickRandomBehavior,
  type MicroBehavior,
  type MicroBehaviorTarget,
  type MicroBehaviorKind,
} from "./behaviors/MicroBehaviors";

// Animation pipeline.
export { AnimationMixerManager, type PlayOneShotOptions } from "./animation/AnimationMixerManager";
export { VrmaLoader, buildGltfLoader, type ResolvedVrma } from "./animation/VrmaLoader";

export {
  phonemeToViseme,
  amplitudeFromPCM,
  decodePCM,
} from "./lipSync/LipSync";

export type {
  CompanionPackage,
  CompanionState,
  CompanionAvatarConfig,
  CompanionStandConfig,
  CompanionVoiceConfig,
  CompanionAnimationConfig,
  CompanionAnimationSetConfig,
  CompanionAnimationSet,
  CompanionIdleLayerTunings,
  CompositionConfig,
  CompanionMouseConfig,
  CompanionStateGlowConfig,
  CompanionBubbleConfig,
  CompanionStateGlowConfig as StateGlowConfig,
  CompanionScale,
  SCALE_DISTANCE_MULTIPLIER,
  AvatarMood,
  AvatarPose,
  IdleBlend,
  IdleLayerTuning,
  LayeredPose,
  AnimationSlot,
  AnimationSlotName,
  SchedulerEvent,
  GlobalManifest,
} from "./types";
