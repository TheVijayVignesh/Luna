/**
 * AnimationMixerManager — the single THREE.AnimationMixer
 * instance that plays all VRMA clips for one companion.
 *
 * Responsibilities:
 *   - Own the THREE.AnimationMixer bound to the VRM's scene.
 *   - Hold a library of `SlotEntry` records, one per slot in
 *     the companion's animation set. Each slot has either a
 *     `THREE.AnimationAction` (when a VRMA loaded successfully)
 *     or `null` (procedural fallback path).
 *   - Drive the mixer's update each frame (called by
 *     AnimationController.tick()).
 *   - Handle crossfading when a slot is "triggered" (e.g. a
 *     wave overlay) and when it returns to neutral.
 *
 * Action lifecycle:
 *   - `loadSlot(name, clip, opts)` builds the action, sets
 *     loop mode, and parks it at weight 0.
 *   - `setSlotActive(name, weight, fadeSec)` fades the
 *     action's weight from its current value to `weight` over
 *     `fadeSec` seconds. The base slot typically sits at
 *     weight 1; overlay slots oscillate 0→1→0.
 *   - `setSlotSpeed(name, speed)` adjusts playback rate.
 *   - `playOneShot(name, ...)` is a convenience for short
 *     overlays: it fades the action up, lets it run, and
 *     fades it back. Used by the scheduler.
 *
 * The mixer writes the resulting pose directly to the VRM's
 * humanoid bones (and expression manager). After `update()`,
 * the AvatarController can apply additional procedural pose
 * offsets for the layers the base clip doesn't drive (eye
 * bones, blink expression, etc).
 */

import * as THREE from "three";
import type { VRM } from "@pixiv/three-vrm";
import type { AnimationSlot, AnimationSlotName } from "../types";
import type { ResolvedVrma } from "./VrmaLoader";

/** Per-slot state inside the mixer. */
interface SlotEntry {
  name: AnimationSlotName;
  action: THREE.AnimationAction | null;
  weight: number;          // current effective weight (after ramps)
  weightTarget: number;    // target weight (0 or 1 typically)
  fadeSec: number;         // current fade duration
  fadeRate: number;        // weight per second
  speed: number;
  loop: boolean;
  source: string | null;   // URL or "<procedural>"
  /** When the action finished playing. For one-shots we use
   *  this to auto-disable the action. */
  finished: boolean;
}

export interface PlayOneShotOptions {
  /** Slot name (must have been loaded already). */
  slot: AnimationSlotName;
  /** Crossfade-in duration (s). Defaults to the slot's
   *  configured crossfade. */
  fadeInSec?: number;
  /** Crossfade-out duration (s). Defaults to the same as
   *  fade-in. */
  fadeOutSec?: number;
  /** Override the slot's playback speed. */
  speed?: number;
  /** Optional playback start offset in seconds. */
  startTime?: number;
}

export class AnimationMixerManager {
  private readonly mixer: THREE.AnimationMixer;
  private readonly slots = new Map<AnimationSlotName, SlotEntry>();

  constructor(vrm: VRM) {
    this.mixer = new THREE.AnimationMixer(vrm.scene);
  }

  /**
   * Register a slot in the mixer. The slot may be `procedural`
   * (resolvedUrl === null), in which case the manager keeps
   * an entry but no action — overlay callers should skip
   * non-existent actions.
   */
  registerSlot(slot: AnimationSlotName, spec: AnimationSlot): void {
    this.slots.set(slot, {
      name: slot,
      action: null,            // populated by loadSlot() when clip is ready
      weight: spec.loop ? spec.mixWeight : 0,
      weightTarget: spec.loop ? spec.mixWeight : 0,
      fadeSec: spec.crossfadeSec,
      fadeRate: 0,
      speed: spec.speed,
      loop: spec.loop,
      source: spec.resolvedUrl ?? "<procedural>",
      finished: false,
    });
  }

  /**
   * Bind a resolved VRMA to a previously-registered slot. If
   * the slot is the base loop, start playing immediately. If
   * it's a one-shot, park the action at weight 0.
   */
  loadSlot(slot: AnimationSlotName, resolved: ResolvedVrma, spec: AnimationSlot): void {
    const entry = this.slots.get(slot);
    if (!entry) {
      console.warn(`[mixer] loadSlot(${slot}) called before registerSlot; ignoring`);
      return;
    }
    // Replace any previous action.
    if (entry.action) {
      entry.action.stop();
    }
    const action = this.mixer.clipAction(resolved.clip);
    action.setLoop(spec.loop ? THREE.LoopRepeat : THREE.LoopOnce, Infinity);
    action.clampWhenFinished = !spec.loop;
    action.setEffectiveWeight(spec.loop ? spec.mixWeight : 0);
    action.setEffectiveTimeScale(spec.speed);
    action.enabled = true;
    if (spec.loop) {
      action.reset().play();
    } else {
      action.reset();
      action.play();
    }
    entry.action = action;
    entry.speed = spec.speed;
    entry.loop = spec.loop;
    entry.source = resolved.source;
    entry.weight = spec.loop ? spec.mixWeight : 0;
    entry.weightTarget = spec.loop ? spec.mixWeight : 0;
    entry.finished = false;
  }

  /** Mark a slot as having no VRMA — caller is expected to use
   *  the procedural fallback for that slot. The slot's existing
   *  action (if any) is stopped and removed. */
  unloadSlot(slot: AnimationSlotName): void {
    const entry = this.slots.get(slot);
    if (!entry) return;
    if (entry.action) entry.action.stop();
    entry.action = null;
    entry.source = "<procedural>";
    entry.weight = entry.loop ? entry.weight : 0;
    entry.weightTarget = entry.loop ? entry.weight : 0;
  }

  /**
   * Set a slot's effective weight. `fadeSec` controls how long
   * the linear ramp takes. A `fadeSec` of 0 snaps the weight.
   */
  setSlotActive(
    slot: AnimationSlotName,
    weightTarget: number,
    fadeSec: number = 0,
  ): void {
    const entry = this.slots.get(slot);
    if (!entry) return;
    entry.weightTarget = Math.max(0, Math.min(1, weightTarget));
    entry.fadeSec = Math.max(0, fadeSec);
    entry.fadeRate = entry.fadeSec > 0
      ? (entry.weightTarget - entry.weight) / entry.fadeSec
      : 0;
  }

  /** Adjust the playback speed of a slot. */
  setSlotSpeed(slot: AnimationSlotName, speed: number): void {
    const entry = this.slots.get(slot);
    if (!entry) return;
    entry.speed = speed;
    if (entry.action) entry.action.setEffectiveTimeScale(speed);
  }

  /**
   * Convenience helper for short overlay actions (wave,
   * thinking, etc.). The action fades in over `fadeInSec`,
   * runs once, and fades out over `fadeOutSec`. Returns the
   * slot name so the caller can chain scheduling.
   */
  playOneShot(opts: PlayOneShotOptions): void {
    const entry = this.slots.get(opts.slot);
    if (!entry) {
      console.warn(`[mixer] playOneShot on unknown slot: ${opts.slot}`);
      return;
    }
    if (!entry.action) {
      // No VRMA — caller is expected to drive this slot
      // procedurally. Skip silently.
      return;
    }
    if (opts.speed !== undefined) {
      entry.action.setEffectiveTimeScale(opts.speed);
      entry.speed = opts.speed;
    }
    if (opts.startTime !== undefined) {
      entry.action.time = opts.startTime;
    }
    entry.action.reset();
    entry.action.setLoop(THREE.LoopOnce, 1);
    entry.action.clampWhenFinished = true;
    entry.action.enabled = true;
    entry.action.play();
    entry.weightTarget = 1;
    entry.weight = 0;
    entry.fadeSec = opts.fadeInSec ?? 0.25;
    entry.fadeRate = 1 / Math.max(0.0001, entry.fadeSec);
    entry.finished = false;
  }

  /**
   * Drive the mixer one frame. Also handles fade ramps for
   * every slot. Called by AnimationController.tick().
   */
  update(dt: number): void {
    // Advance all active fades before updating the mixer so
    // the per-frame weight is what gets baked into the bones.
    for (const entry of this.slots.values()) {
      if (entry.fadeSec > 0) {
        entry.weight += entry.fadeRate * dt;
        if (
          (entry.fadeRate >= 0 && entry.weight >= entry.weightTarget) ||
          (entry.fadeRate < 0 && entry.weight <= entry.weightTarget)
        ) {
          entry.weight = entry.weightTarget;
          entry.fadeSec = 0;
          entry.fadeRate = 0;
        }
      }
      if (entry.action) {
        entry.action.setEffectiveWeight(entry.weight);
        // For one-shots, when the action has completed its
        // hold (faded in, ran once, faded back to 0), mark
        // it finished. The scheduler polls this to know
        // when to schedule the next event.
        if (!entry.loop && entry.weight <= 0.001 && entry.weightTarget <= 0) {
          entry.action.paused = true;
          entry.finished = true;
        }
      }
    }
    this.mixer.update(dt);
  }

  /** Current weight for a slot (0..1). */
  getSlotWeight(slot: AnimationSlotName): number {
    return this.slots.get(slot)?.weight ?? 0;
  }

  /** Whether the slot's one-shot action has finished its
   *  envelope. Always false for looping slots. */
  isSlotFinished(slot: AnimationSlotName): boolean {
    return this.slots.get(slot)?.finished ?? false;
  }

  /** Whether the slot has a VRMA loaded (vs procedural only). */
  hasClip(slot: AnimationSlotName): boolean {
    const entry = this.slots.get(slot);
    return !!entry && !!entry.action;
  }

  /** Whether the slot is currently at weight > 0.001 (i.e.
   *  actively playing). Looping base / idle slots stay at
   *  weight 1 when active; one-shots drop to 0 after the
   *  envelope completes. */
  isSlotActive(slot: AnimationSlotName): boolean {
    const entry = this.slots.get(slot);
    return !!entry && entry.weight > 0.001;
  }

  /** Whether any slot in the `idle_*` namespace is loaded.
   *  The AnimationController uses this to decide whether the
   *  body is owned by the mixer (i.e. bodyOwnedByMixer should
   *  be true), so the procedural system stays off the body
   *  bones regardless of which idle state is currently active. */
  hasAnyIdleClip(): boolean {
    for (const [name, entry] of this.slots.entries()) {
      if (name === "base") continue;
      if (typeof name === "string" && name.startsWith("idle_") && entry.action) {
        return true;
      }
    }
    return false;
  }

  /** Whether any idle slot is currently at weight > 0.001.
   *  True during crossfade-in and while the idle is fully
   *  active; false briefly during the fade-out tail. */
  isAnyIdleActive(): boolean {
    for (const [name, entry] of this.slots.entries()) {
      if (name === "base") continue;
      if (typeof name === "string" && name.startsWith("idle_") && entry.weight > 0.001) {
        return true;
      }
    }
    return false;
  }

  /** Reset all one-shots back to weight 0 (e.g. on state
   *  change). Looping base slot keeps its weight. */
  resetOverlays(): void {
    for (const [name, entry] of this.slots.entries()) {
      if (name === "base") continue;
      if (entry.action) {
        entry.action.stop();
      }
      entry.weight = 0;
      entry.weightTarget = 0;
      entry.fadeSec = 0;
      entry.fadeRate = 0;
      entry.finished = true;
    }
  }

  /** Free the mixer's bindings. Called when the avatar is
   *  disposed. */
  dispose(): void {
    for (const entry of this.slots.values()) {
      if (entry.action) entry.action.stop();
    }
    this.slots.clear();
    this.mixer.stopAllAction();
    // Note: the mixer's `uncacheRoot` and root binding are
    // freed when the avatar's scene is GC'd; we don't have
    // to dispose the mixer explicitly.
  }
}
