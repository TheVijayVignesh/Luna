/**
 * AnimationController — the brain of the avatar's behaviour.
 *
 * Phase 6 — multi-clip idle library. Owns:
 *   - AnimationMixerManager  (THREE.AnimationMixer + VRMA clips)
 *   - VrmaLoader             (loads .vrma files)
 *   - IdleStateMachine       (weighted random selection between
 *                             VRMAs in the companion's idle library)
 *   - LayeredIdle            (procedural layered pose for face/eyes only)
 *   - Scheduler              (micro-action sequencer)
 *
 * The body is driven by an idle state machine. The companion
 * manifest declares a pool of authored VRMAs grouped into
 * "states" (relaxed, look_around, thinking, …). The state
 * machine picks the next state by weighted random selection
 * when the current state expires and announces the new clip
 * + the previous one. The AnimationController crossfades
 * between them in the mixer. The result is a "living
 * character" feel rather than a single looping animation.
 *
 * The procedural system contributes only:
 *   - blink expression
 *   - eye saccades
 *   - micro-expressions (smile, widen, soften)
 *   - tiny head drift (added on top of the VRMA's head pose)
 *   - mouth shape (TTS-driven)
 *
 * Frame loop (back to front):
 *   1. resetProceduralBones() — clear residual rotations.
 *   2. scheduler.tick() — fire due events, queue next.
 *   3. state machine tick + crossfade — switch idle clip if the
 *      current state expired. Fades the previous clip out and
 *      the new clip in over the state's fadeInSec / fadeOutSec.
 *   4. AnimationMixer.update(dt) — drives the active idle clip
 *      and any one-shot overlay actions.
 *   5. LayeredIdle.tick(dt) — procedural pose for eyes/face only.
 *   6. Mouse gaze — added on top of the head.
 *   7. composePose() — final LayeredPose. When any idle is
 *      active, body channels are zeroed so the procedural
 *      does not fight the mixer.
 *   8. avatar.applyLayeredPose(pose) — absolute rest+offset
 *      write to bones (and expressions).
 *   9. avatar.tick(dt) — mouth smoothing + VRM update.
 *  10. effects.tick() + lighting.tick()
 *
 * State transitions (idle / listening / thinking / speaking /
 * error) reset the overlay queue, re-pace the scheduler, and
 * (future) hint the next idle state via the state machine.
 *
 * The controller is the only place that knows about all the
 * other controllers' update paths. From the renderer's
 * perspective, AnimationController is just another tick
 * callback.
 */

import type {
  AvatarMood,
  CompanionPackage,
  CompanionState,
  LayeredPose,
  AnimationSlotName,
  IdleSlotName,
} from "../types";
import { LayeredIdle } from "../behaviors/IdleLayers";
import { Scheduler } from "../behaviors/Scheduler";
import type { AvatarController } from "./AvatarController";
import type { EffectsController } from "./EffectsController";
import type { LightingController } from "./LightingController";
import type { MouseInteractionController, GazeTarget } from "./MouseInteractionController";
import { AnimationMixerManager, type PlayOneShotOptions } from "../animation/AnimationMixerManager";
import { VrmaLoader, type ResolvedVrma } from "../animation/VrmaLoader";
import { IdleStateMachine, type IdleTickResult } from "../animation/IdleStateMachine";

/** Map from SchedulerEvent.type to a slot name. */
function slotForEvent(eventType: import("../types").SchedulerEvent["type"]): AnimationSlotName | null {
  switch (eventType) {
    case "blink":         return "blink";
    case "look":          return "look";
    case "head_tilt":     return "head_tilt";
    case "weight_shift":  return "weight_shift";
    case "expression":    return "expression";
    case "wave":          return "wave";
    case "idle_pause":    return null;
  }
}

export class AnimationController {
  private readonly config: CompanionPackage;
  private readonly avatar: AvatarController;
  private readonly effects: EffectsController;
  private readonly lighting: LightingController;
  private readonly mouse: MouseInteractionController;
  private readonly vrmaLoader: VrmaLoader;
  private mixer: AnimationMixerManager | null = null;
  private readonly idle: LayeredIdle;
  private readonly scheduler: Scheduler;
  /** Idle state machine — drives the body from a library of
   *  VRMAs. Null when the companion doesn't declare an
   *  `idleLibrary` (the legacy single-`baseClip` mode). */
  private idleSM: IdleStateMachine | null = null;
  private state: CompanionState = "idle";
  /** Unsub function for the scheduler listener (kept so
   *  dispose() can detach it cleanly). */
  private offScheduler: (() => void) | null = null;
  /** Promise tracking the in-flight VRMA loads so callers
   *  can await if they need to. */
  private vrmaLoadPromise: Promise<void> = Promise.resolve();
  /** Per-turn talking-state rotation index. The avatar cycles through
   *  the declared talking_* states so consecutive utterances don't use
   *  the exact same clip pool. */
  private talkingIndex = 0;

  constructor(opts: {
    companion: CompanionPackage;
    avatar: AvatarController;
    effects: EffectsController;
    lighting: LightingController;
    mouse: MouseInteractionController;
  }) {
    this.config = opts.companion;
    this.avatar = opts.avatar;
    this.effects = opts.effects;
    this.lighting = opts.lighting;
    this.mouse = opts.mouse;
    this.vrmaLoader = new VrmaLoader();
    this.idle = new LayeredIdle(opts.companion.idleTunings);
    this.scheduler = new Scheduler();
    this.offScheduler = this.scheduler.onEvent((event) => this.onSchedulerEvent(event));
  }

  /** Initialise the animation mixer once the VRM is loaded. */
  async init(): Promise<void> {
    const vrm = this.avatar.getVRM();
    if (!vrm) return;
    this.mixer = new AnimationMixerManager(vrm);
    // Register all slots with the manager. The base slot
    // is owned by the companion's `baseClip` VRMA — there
    // is no procedural fallback for it. If the VRMA fails
    // to load, the slot remains empty and the avatar
    // shows its raw bind pose for that frame.
    const set = this.config.resolvedAnimationSet;
    for (const [name, spec] of Object.entries(set.slots)) {
      if (!spec) continue;
      this.mixer.registerSlot(name as AnimationSlotName, spec);
    }
    // Boot the idle state machine if the companion declared
    // an idle library. The state machine anchors its reference
    // time to the FIRST tick it receives (the renderer's
    // clock), so loading time is correctly absorbed. After that
    // the state machine ticks from the renderer's nowSec
    // directly, so transitions fire at the configured durations
    // regardless of when the page loaded.
    if (set.idleLibrary) {
      this.idleSM = new IdleStateMachine(set.idleLibrary);
    }
    // Kick off async VRMA loads in parallel. The promise is
    // exposed via `whenVRMALoaded()` for callers that want
    // to wait (e.g. tests).
    this.vrmaLoadPromise = this.loadAllVrmaClips();
  }

  /** Awaitable: resolves once all VRMA loads have settled. */
  whenVRMALoaded(): Promise<void> {
    return this.vrmaLoadPromise;
  }

  setState(state: CompanionState): void {
    if (this.state === state) return;
    this.state = state;
    this.idle.setState(state);
    this.scheduler.setState(state);
    this.effects.setState(state);
    this.lighting.setState(state);
    this.avatar.setMood(this.moodFromState(state));
    // Drop any in-flight overlay so the new state isn't
    // fighting an old offset. (Don't touch the idle slots —
    // those are managed by the state machine.)
    if (this.mixer) this.mixer.resetOverlays();
    // Phase 6: HOLD the conversational animation while speaking /
    // listening / thinking. The state machine must NOT let an idle
    // clip expire mid-sentence — talking is the primary motion, idle
    // is only subtle secondary motion. On returning to idle we release
    // the hold and let the idle library resume naturally.
    if (this.idleSM) {
      switch (state) {
        case "speaking": {
          const talking = this.nextTalkingState();
          if (talking) this.idleSM.holdState(talking);
          break;
        }
        case "listening":
          this.idleSM.holdState("listening");
          break;
        case "thinking":
          this.idleSM.holdState("thinking");
          break;
        case "idle":
        case "error":
        default:
          this.idleSM.releaseHold();
          this.idleSM.hintNextState("relaxed");
          break;
      }
    }
  }

  currentState(): CompanionState { return this.state; }

  /** Hint the next idle state — used by the brain when entering
   *  listening / thinking / speaking. The hint is one-shot: the
   *  next `tick()` will force-transition into the named state
   *  (crossfading from the current clip). The hint is cleared
   *  after the transition fires. Calling this multiple times
   *  before a transition only keeps the last hint.
   *
   *  No-op if the named state isn't declared in the companion's
   *  idleLibrary. No-op if no idle library is declared.
   *
   *  Use case (Phase 4+ speech):
   *    onTtsStart():  animationController.hintIdleState("talking_relaxed")
   *    onTtsEnd():    animationController.hintIdleState("relaxed")
   *    onUserSpeak(): animationController.hintIdleState("listening")
   *    onThinking:    animationController.hintIdleState("thinking")
   */
  hintIdleState(name: string): void {
    // Phase 6: while the machine is HELD in a conversational state
    // (speaking / listening / thinking), a stray idle hint must not
    // override the primary motion. The hold wins until release.
    if (this.idleSM?.isHeld()) return;
    this.idleSM?.hintNextState(name);
  }

  /** Per-frame tick. Drives all output controllers. */
  tick(dt: number, nowSec: number): void {
    // 0. Tell the avatar whether ANY idle / base clip is
    //    driving the body bones. When true, the procedural
    //    must NOT touch the body (writing `rest + 0 = bind
    //    T-pose` would clobber the VRMA's standing pose).
    const baseLoaded = (this.mixer?.hasClip("base") ?? false) || (this.mixer?.hasAnyIdleClip() ?? false);
    this.avatar.setBodyOwnedByMixer(baseLoaded);
    // 1. Reset the procedural bones to their rest pose so
    //    the per-frame additive composition does not
    //    accumulate over time. When the mixer owns the body
    //    bones, this only resets the eyes (face expressions
    //    are overwritten by applyLayeredPose every frame).
    this.avatar.resetProceduralBones();
    // 2. Scheduler — fire due events.
    this.scheduler.tick(nowSec);
    // 3. Idle state machine — pick the next clip + crossfade
    //    if the current state expired. The state machine is
    //    clocked from the renderer's nowSec directly (it
    //    anchors its reference time on the first tick), so
    //    duration math is in the same units as the scheduler.
    if (this.idleSM && this.mixer) {
      const tick: IdleTickResult = this.idleSM.tick(nowSec);
      if (tick.transitioned) {
        const toSlot = clipToIdleSlot(tick.currentClip);
        const fromSlot = tick.previousClip ? clipToIdleSlot(tick.previousClip) : null;
        if (fromSlot && this.mixer.hasClip(fromSlot)) {
          this.mixer.setSlotActive(fromSlot, 0, tick.fadeOutSec);
        }
        if (toSlot && this.mixer.hasClip(toSlot)) {
          this.mixer.setSlotActive(toSlot, 1, tick.fadeInSec);
        }
        console.info(
          `[anim] idle state → ${tick.currentState.name} (${tick.currentClip}) ` +
          `from ${tick.previousClip ?? "<initial>"} fade ${tick.fadeInSec.toFixed(2)}s in / ${tick.fadeOutSec.toFixed(2)}s out`,
        );
      }
    }
    // 4. Mixer — advance the active idle clip + any overlay
    //    clips. The mixer writes its pose on top of the rest
    //    pose we just restored.
    this.mixer?.update(dt);
    // 5. LayeredIdle — procedural layered pose for face / eyes.
    const layered: LayeredPose = this.idle.tick(dt, nowSec);
    // 6. Mouse gaze.
    const gaze = this.mouse.tick(dt, nowSec);
    // 7. Compose the final pose.
    const pose = this.composePose(layered, gaze, baseLoaded);
    // 8. If any idle / base clip is loaded, suppress the
    //    procedural breath. The eye/face/expression layers
    //    keep running — they're not owned by the clip.
    if (baseLoaded) {
      pose.breathRatio = 1.0;
    }
    this.avatar.applyLayeredPose(pose);
    this.avatar.tick(dt);
    // 9. Drive the glow / light controllers.
    this.effects.tick(dt, nowSec);
    this.lighting.tick(dt);
  }

  dispose(): void {
    this.offScheduler?.();
    this.offScheduler = null;
    this.mixer?.dispose();
    this.mixer = null;
    this.idleSM = null;
    this.vrmaLoader.dispose();
    this.scheduler.dispose();
  }

  // -- internals --------------------------------------------------------

  private async loadAllVrmaClips(): Promise<void> {
    if (!this.mixer) return;
    const vrm = this.avatar.getVRM();
    if (!vrm) return;
    const set = this.config.resolvedAnimationSet;
    const tasks: Promise<void>[] = [];
    let firstIdleSlot: AnimationSlotName | null = null;
    for (const [name, spec] of Object.entries(set.slots)) {
      if (!spec || !spec.resolvedUrl) continue;
      const slot = name as AnimationSlotName;
      const url = spec.resolvedUrl;
      tasks.push((async () => {
        const resolved: ResolvedVrma | null = await this.vrmaLoader.load(url, vrm);
        if (!resolved) {
          this.mixer?.unloadSlot(slot);
          return;
        }
        if (!this.mixer) return;
        this.mixer.loadSlot(slot, resolved, spec);
        // For idle slots, start at weight 0; the state
        // machine will fade them up when their state
        // activates.
        if (typeof slot === "string" && slot.startsWith("idle_")) {
          this.mixer.setSlotActive(slot, 0, 0);
          if (!firstIdleSlot) firstIdleSlot = slot;
        }
        console.info(`[animation] loaded VRMA slot ${slot} ← ${url}`);
      })());
    }
    await Promise.allSettled(tasks);
    // After all idle clips are loaded, kick the initial one
    // to weight 1. Without this, the avatar would stay in
    // its bind T-pose until the state machine's first
    // transition fires.
    if (this.idleSM && this.mixer && firstIdleSlot) {
      // Re-evaluate the state machine so the current state
      // matches what's actually loaded.
      const currentClip = this.idleSM.getCurrentClip();
      const slot = clipToIdleSlot(currentClip);
      if (slot && this.mixer.hasClip(slot)) {
        this.mixer.setSlotActive(slot, 1, 0.8);
        console.info(`[anim] idle initial → ${currentClip} (slot ${slot}, 0.8s fade-in)`);
      }
    }
  }

  /** Handle a scheduler event. Route to either the VRMA
   *  mixer (one-shot) or the procedural LayeredIdle (overlay
   *  pose). The two paths complement each other — a VRMA
   *  "wave" can layer on top of a procedural breathing base. */
  private onSchedulerEvent(event: import("../types").SchedulerEvent): void {
    // Always push the overlay to the procedural system so the
    // base breath / head micro-motion continues underneath.
    this.idle.triggerOverlay(event);
    // If the event maps to a slot with a loaded VRMA, also
    // play the VRMA one-shot.
    const slot = slotForEvent(event.type);
    if (slot && this.mixer?.hasClip(slot)) {
      const opts: PlayOneShotOptions = {
        slot,
        fadeInSec: 0.25,
        fadeOutSec: 0.30,
        speed: 1.0,
      };
      this.mixer.playOneShot(opts);
    }
    // Chain the next scheduler event.
    this.scheduler.chainNext(event);
  }

  /** Compose layered pose + mouse gaze into a final
   *  LayeredPose. Mouse gaze is added on top of the head
   *  rotation; eyes blend with the gaze weight.
   *
   *  When any idle / base clip is loaded, the body's bones
   *  are owned by the clip. We zero out the procedural
   *  offsets for those channels so we don't fight the mixer.
   *  The procedural only contributes the eye / face /
   *  micro-expression layer.
   *
   *  When no clip is loaded, the procedural is the whole
   *  idle. All channels contribute their full offset.
   */
  private composePose(layered: LayeredPose, gaze: GazeTarget, hasBaseClip: boolean): LayeredPose {
    const cfg = this.config.mouse;
    const gazeYaw = gaze.weight > 0 ? gaze.x * cfg.headYawMax * gaze.weight : 0;
    const gazePitch = gaze.weight > 0 ? -gaze.y * cfg.headPitchMax * gaze.weight : 0;
    const bodyScale = hasBaseClip ? 0 : 1;
    const headYaw = layered.headYaw * bodyScale + gazeYaw;
    const headPitch = layered.headPitch * bodyScale + gazePitch;
    let eyeX = layered.eyeX;
    let eyeY = layered.eyeY;
    if (gaze.weight > 0) {
      eyeX = eyeX * (1 - gaze.weight) + gaze.x * gaze.weight;
      eyeY = eyeY * (1 - gaze.weight) + gaze.y * gaze.weight;
    }
    return {
      breathRatio:    layered.breathRatio,
      spineRoll:      layered.spineRoll * bodyScale,
      spineYaw:       layered.spineYaw * bodyScale,
      hipRoll:        layered.hipRoll * bodyScale,
      hipSway:        layered.hipSway * bodyScale,
      chestYaw:       layered.chestYaw * bodyScale,
      chestPitch:     layered.chestPitch * bodyScale,
      leftShoulderYaw: layered.leftShoulderYaw * bodyScale,
      rightShoulderYaw: layered.rightShoulderYaw * bodyScale,
      leftArmSway:    layered.leftArmSway * bodyScale,
      rightArmSway:   layered.rightArmSway * bodyScale,
      leftWristFlex:  layered.leftWristFlex * bodyScale,
      rightWristFlex: layered.rightWristFlex * bodyScale,
      neckPitch:      layered.neckPitch * bodyScale,
      neckYaw:        layered.neckYaw * bodyScale,
      headPitch, headYaw,
      headRoll:       layered.headRoll * bodyScale,
      eyeX, eyeY,
      blink:          layered.blink,
      mouthOpen:      layered.mouthOpen,
      expressionHappy:     layered.expressionHappy,
      expressionRelaxed:   layered.expressionRelaxed,
      expressionSurprised: layered.expressionSurprised,
    };
  }

  private moodFromState(state: CompanionState): AvatarMood {
    switch (state) {
      case "listening": return "listening";
      case "thinking":  return "thinking";
      case "speaking":  return "happy";
      case "error":     return "sad";
      case "idle":
      default:          return "neutral";
    }
  }

  /** Pick the next talking state for this utterance, rotating through
   *  the declared `talking_*` idle states so consecutive sentences don't
   *  reuse the exact same clip pool. Falls back to "talking_relaxed",
   *  then to any declared state, then null (idle machine keeps current).
   */
  private nextTalkingState(): string | null {
    const declared = new Set<string>();
    const library = this.config.resolvedAnimationSet.idleLibrary;
    const states = library?.states ?? [];
    for (const s of states) {
      if (s.name.startsWith("talking_")) declared.add(s.name);
    }
    if (declared.size === 0) {
      return states.find((s) => s.name === "talking_relaxed")?.name ?? null;
    }
    const names = Array.from(declared).sort();
    const name = names[this.talkingIndex % names.length];
    this.talkingIndex += 1;
    return name;
  }
}

/** Map a clip filename (e.g. "animations/cool.vrma") to its
 *  idle slot name (e.g. "idle_cool"). The basename is
 *  stripped of its extension and prefixed with "idle_". */
function clipToIdleSlot(filename: string): IdleSlotName {
  // Strip directory.
  const slash = Math.max(filename.lastIndexOf("/"), filename.lastIndexOf("\\"));
  const base = slash >= 0 ? filename.slice(slash + 1) : filename;
  // Strip extension.
  const dot = base.lastIndexOf(".");
  const stem = dot > 0 ? base.slice(0, dot) : base;
  return `idle_${stem}` as IdleSlotName;
}
