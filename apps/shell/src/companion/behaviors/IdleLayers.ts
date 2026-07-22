/**
 * LayeredIdle — natural idle motion built from independent
 * skeletal layers.
 *
 * Replaces the older `IdleSystem` whose single sinusoid drove
 * the whole model via a chest-bone scale (which read as
 * "pendulum" because nothing else moved). The new design
 * stacks many slow oscillators on different bones so the
 * avatar never looks procedural.
 *
 * Layers (all additive, all independent, all slow):
 *   1. Breath  — chest XZ scale (ribcage expansion). Drives
 *                the natural inhale/exhale cycle.
 *   2. Weight  — slow hip roll + hip sway; the avatar's weight
 *                migrates between feet every ~14s.
 *   3. Spine   — spine micro-rotation (yaw + roll) on the
 *                spine/upperChest bones.
 *   4. Shoulders—clavicle micro-rotation. Tiny, almost
 *                invisible — but it dissolves the rigidity.
 *   5. Arms    — gentle symmetric arm sway on the upper arm
 *                bones. Slower than breath.
 *   6. Wrists  — micro wrist flexion. Imperceptible unless
 *                stared at, exactly the goal.
 *   7. Neck    — small neck pitch/yaw independent of head.
 *   8. Head    — micro head sway + tiny pitch. Head motion
 *                is the most visible layer, so it stays tiny.
 *   9. Eyes    — saccade-style eye drift with smooth lerp.
 *  10. Blink   — Gaussian-curved blink state.
 *
 * Each layer has its own period (none aligned to breath or
 * to each other), so the composite never falls into a visible
 * loop. A small amount of low-frequency noise jitter is
 * applied to each period to keep even long-term observers
 * from finding a pattern.
 *
 * The output is a `LayeredPose` — additive offsets the
 * AvatarController applies to the bones AFTER any base VRMA
 * clip has been written to them. This means we can run this
 * system in parallel with a base VRMA; the base drives the
 * body, the layered system drives the eyes + face (which
 * the base clip doesn't touch).
 *
 * If a slot has a one-shot overlay playing (wave, head_tilt,
 * etc.), the scheduler adds its pose to the layered output
 * via a small wrapper. The wrapper composes one-shots in a
 * separate "overlay" pass and they layer on top.
 */

import type {
  CompanionState,
  IdleLayerTuning,
  LayeredPose,
  CompanionIdleLayerTunings,
  SchedulerEvent,
} from "../types";

const NEUTRAL: LayeredPose = {
  breathRatio: 1.0,
  spineRoll: 0,
  spineYaw: 0,
  hipRoll: 0,
  hipSway: 0,
  chestYaw: 0,
  chestPitch: 0,
  leftShoulderYaw: 0,
  rightShoulderYaw: 0,
  leftArmSway: 0,
  rightArmSway: 0,
  leftWristFlex: 0,
  rightWristFlex: 0,
  neckPitch: 0,
  neckYaw: 0,
  headPitch: 0,
  headYaw: 0,
  headRoll: 0,
  eyeX: 0,
  eyeY: 0,
  blink: 0,
  mouthOpen: 0,
  expressionHappy: 0,
  expressionRelaxed: 0,
  expressionSurprised: 0,
};

function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

/** Per-state default tunings.
 *
 *  Phase 4 visual polish v2 — the procedural system is
 *  intentionally restrained. A standing human is almost
 *  motionless (~95% still); the procedural system adds only
 *  the smallest possible secondary motion on top of the VRM
 *  rest pose. Most body parts (upper arms, wrists, shoulders,
 *  spine, hips weight shift) are not procedurally driven —
 *  they stay at the rest pose. Continuous motion is limited
 *  to: chest XZ breath, eye saccades, blink, micro-expressions,
 *  tiny head drift, and a very slow neck drift.
 *
 *  Amplitudes are in radians (rotations) and unitless
 *  multipliers (scales). */
function defaultTunings(): CompanionIdleLayerTunings {
  const base: IdleLayerTuning = {
    breathPeriodSec: 3.6,
    // 0.7% chest scale change at peak. Subtle.
    breathAmplitude: 0.007,
    blinkRatePerMin: 7,
    blinkDurationMs: 110,
    // Eye drift range in normalised [-1, 1] units.
    eyeDriftRangeX: 0.10,
    eyeDriftRangeY: 0.06,
    eyeSaccadeMinMs: 1800,
    eyeSaccadeMaxMs: 5200,
    // Head drift: only a tiny lateral sway + very slow drift.
    // The drift accumulates over minutes; capped to
    // ±headDriftAmplitude.
    headDriftAmplitude: 0.005,
    // Disabled — the avatar should not appear to lean or
    // shift weight. The rest pose is "balanced"; a true
    // weight shift would require an authored clip.
    weightShiftAmplitude: 0.0,
    weightShiftPeriodSec: 14.0,
    // Disabled — upper arms must remain almost completely
    // stable. Without a base VRMA, the T-pose correction
    // already puts the arms in a relaxed position; the
    // procedural system must not make them flap.
    armSwayAmplitude: 0.0,
    // Disabled — clavicle motion cascades through shoulders
    // and upper arms; even a small amplitude was visible.
    shoulderSwayAmplitude: 0.0,
    // Disabled — the connected skeleton amplifies spine
    // motion; the head visibly sways when the spine moves.
    spineSwayAmplitude: 0.0,
    microExpressionInterval: { minSec: 6, maxSec: 22 },
    microExpressionAmplitude: 0.25,
  };
  return {
    idle:      base,
    listening: { ...base, blinkRatePerMin: 5,
                 eyeDriftRangeX: 0.14, eyeDriftRangeY: 0.08,
                 headDriftAmplitude: 0.008,
                 microExpressionInterval: { minSec: 8, maxSec: 28 } },
    thinking:  { ...base, breathPeriodSec: 4.2, breathAmplitude: 0.005,
                 blinkRatePerMin: 11, headDriftAmplitude: 0.003,
                 microExpressionInterval: { minSec: 10, maxSec: 30 } },
    speaking:  { ...base, breathPeriodSec: 2.6, breathAmplitude: 0.012,
                 blinkRatePerMin: 14,
                 microExpressionAmplitude: 0.4,
                 microExpressionInterval: { minSec: 5, maxSec: 14 } },
    error:     { ...base, breathPeriodSec: 3.0, breathAmplitude: 0.012,
                 blinkRatePerMin: 18, headDriftAmplitude: 0.015,
                 microExpressionInterval: { minSec: 4, maxSec: 12 } },
  };
}

/** The current active overlay (one-shot scheduler event). */
interface OverlayState {
  event: SchedulerEvent;
  /** ms remaining in this overlay's life. */
  remainingMs: number;
  /** Total ms. */
  totalMs: number;
  /** Whether the overlay is in its release phase. */
  releasing: boolean;
  /** Cached pose for the overlay — recomputed each frame. */
  pose: LayeredPose;
}

export class LayeredIdle {
  private readonly tunings: CompanionIdleLayerTunings;
  private currentState: CompanionState = "idle";
  private targetState: CompanionState = "idle";
  private currentTuning: IdleLayerTuning;
  private targetTuning: IdleLayerTuning;
  private readonly smoothingTau = 0.30;

  // Independent phase accumulators — each irrational-ish period
  // so the composite never aligns visibly.
  private breathPhase = 0;
  private weightPhase = Math.random() * Math.PI * 2;
  private weightSideSign = Math.random() < 0.5 ? 1 : -1;
  private spinePhase = Math.random() * Math.PI * 2;
  private shoulderPhase = Math.random() * Math.PI * 2;
  private armPhase = Math.random() * Math.PI * 2;
  private neckPhase = Math.random() * Math.PI * 2;
  private headPhase = Math.random() * Math.PI * 2;
  private headDriftY = 0; // smoothed head yaw drift

  // Eye drift — random saccade target + smooth interpolation.
  private eyeX = 0;
  private eyeY = 0;
  private eyeTargetX = 0;
  private eyeTargetY = 0;
  private nextSaccadeAtMs = 0;

  // Blink state.
  private blinkRemaining = 0;
  private blinkTotal = 0;
  private nextBlinkAtMs = 0;
  private blinkState = 0;

  // Double-blink state (when scheduler forces it).
  private doubleBlink: { remainingMs: number; gap: number } | null = null;

  // Mouth open (for TTS). Driven externally; the layered
  // system just smooths it.
  private mouthTarget = 0;
  private mouthValue = 0;

  // Micro-expression state.
  private expressionState: { kind: "smile" | "widen" | "soften"; remainingMs: number; totalMs: number } | null = null;

  // Active overlay (scheduler one-shots).
  private overlay: OverlayState | null = null;

  // Per-state micro-expression phase so smiles land at slightly
  // different times.
  private microExpressionNextMs = 0;

  constructor(overrides?: Partial<CompanionIdleLayerTunings>) {
    const t = defaultTunings();
    if (overrides) {
      // Allow per-companion override of state tunings. Only
      // overrides for keys the companion explicitly provides
      // are applied.
      for (const k of Object.keys(overrides) as CompanionState[]) {
        if (overrides[k]) t[k] = { ...t[k], ...overrides[k]! };
      }
    }
    this.tunings = t;
    this.currentTuning = { ...t.idle };
    this.targetTuning = { ...t.idle };
    // Stagger initial events.
    this.nextBlinkAtMs = performance.now() + 1500 + Math.random() * 3000;
    this.nextSaccadeAtMs = performance.now() + 800 + Math.random() * 2400;
    this.scheduleNextMicroExpression();
  }

  /** Set the target state. Tunings ramp smoothly. */
  setState(state: CompanionState): void {
    if (this.targetState === state) return;
    this.targetState = state;
    this.targetTuning = { ...this.tunings[state] };
    // Cancel any in-flight overlay; state transitions should
    // feel deliberate.
    this.overlay = null;
    // Re-pace the next blink so we don't blink immediately
    // after the state change.
    this.nextBlinkAtMs = performance.now() + 1200 + Math.random() * 2200;
  }

  currentStateName(): CompanionState { return this.currentState; }

  /** Per-frame tick. dt is seconds, nowSec is renderer time. */
  tick(dt: number, nowSec: number): LayeredPose {
    // 1. Smooth the state tunings (per-key lerp so we don't
    //    snap on state transitions).
    const alpha = 1 - Math.exp(-dt / this.smoothingTau);
    for (const k of Object.keys(this.currentTuning) as (keyof IdleLayerTuning)[]) {
      const a = this.currentTuning[k] as number;
      const b = this.targetTuning[k] as number;
      (this.currentTuning as unknown as Record<string, number>)[k as string] = lerp(a, b, alpha);
    }
    if (this.currentState !== this.targetState) {
      // After ~0.6s of smoothing, declare the state the current
      // one so per-state hooks (e.g. scheduler) can fire.
      this.currentState = this.targetState;
    }

    const tun = this.currentTuning;
    const nowMs = nowSec * 1000;

    // 2. Breath — chest XZ scale.
    const breathFreq = (2 * Math.PI) / Math.max(0.5, tun.breathPeriodSec);
    this.breathPhase += dt * breathFreq;
    const breathRatio = 1 + Math.sin(this.breathPhase) * tun.breathAmplitude;

    // 3. Weight shift — slow hip roll with sign flip every
    //    ~7-10s, so the avatar "shifts weight" between feet.
    const weightFreq = (2 * Math.PI) / Math.max(2, tun.weightShiftPeriodSec);
    this.weightPhase += dt * weightFreq;
    let weight = Math.sin(this.weightPhase) * tun.weightShiftAmplitude;
    // Bias the roll toward the current sign (so the model
    // leans for a few seconds, then returns, then leans the
    // other way).
    weight *= this.weightSideSign;
    if (Math.sin(this.weightPhase) > 0.95) {
      // Near a positive peak — flip the side bias so the
      // next cycle leans the other way.
      this.weightSideSign = -this.weightSideSign;
    }

    // 4. Spine micro-rotation. Different period from breath
    //    and weight so the body doesn't feel patterned.
    const spineFreq = 0.32 + Math.sin(nowSec * 0.05) * 0.04;
    this.spinePhase += dt * spineFreq * Math.PI * 2;
    const spineYaw = Math.sin(this.spinePhase) * tun.spineSwayAmplitude * 0.5;
    const spineRoll = Math.cos(this.spinePhase) * tun.spineSwayAmplitude * 0.35;

    // 5. Shoulders — micro clavicle motion.
    const shoulderFreq = 0.18 + Math.sin(nowSec * 0.04) * 0.03;
    this.shoulderPhase += dt * shoulderFreq * Math.PI * 2;
    const shoulder = Math.sin(this.shoulderPhase) * tun.shoulderSwayAmplitude;
    const leftShoulderYaw = -shoulder;
    const rightShoulderYaw = shoulder;

    // 6. Arms — symmetric sway on the upper arms.
    const armFreq = 0.22 + Math.sin(nowSec * 0.05) * 0.03;
    this.armPhase += dt * armFreq * Math.PI * 2;
    const arm = Math.sin(this.armPhase) * tun.armSwayAmplitude;
    const leftArmSway = -arm;
    const rightArmSway = arm;

    // 7. Wrists — no procedural motion. The hands should
    //    be glued to the rest pose; any drift is the
    //    ragdoll effect the user complained about.
    const leftWristFlex = 0;
    const rightWristFlex = 0;

    // 8. Neck micro-motion (separate from head) — very small.
    const neckFreq = 0.15 + Math.sin(nowSec * 0.04) * 0.02;
    this.neckPhase += dt * neckFreq * Math.PI * 2;
    const neckPitch = Math.sin(this.neckPhase) * 0.003;
    const neckYaw = Math.cos(this.neckPhase) * 0.004;

    // 9. Head micro-motion. A small drift over a long idle —
    // barely perceptible, but enough to dissolve the "frozen"
    // feel.
    const headFreq = 0.42 + Math.sin(nowSec * 0.06) * 0.06;
    this.headPhase += dt * headFreq * Math.PI * 2;
    const headDriftRate = (Math.random() - 0.5) * 0.00012;
    this.headDriftY = Math.max(-tun.headDriftAmplitude,
      Math.min(tun.headDriftAmplitude, this.headDriftY + headDriftRate));
    // Base head motion: ~0.003 rad ≈ 0.17° — basically still.
    const headYaw = Math.sin(this.headPhase) * 0.003 + this.headDriftY;
    const headPitch = Math.cos(this.headPhase * 0.6) * 0.002;
    const headRoll = Math.sin(this.headPhase * 0.4) * 0.001;

    // 10. Eye saccade — pick a new target every 1.8-5.2s.
    if (nowMs >= this.nextSaccadeAtMs) {
      const basePeriod = tun.eyeSaccadeMinMs + Math.random() * (tun.eyeSaccadeMaxMs - tun.eyeSaccadeMinMs);
      this.nextSaccadeAtMs = nowMs + basePeriod;
      this.eyeTargetX = (Math.random() * 2 - 1) * tun.eyeDriftRangeX;
      this.eyeTargetY = (Math.random() * 2 - 1) * tun.eyeDriftRangeY;
    }
    const eyeAlpha = 1 - Math.exp(-dt / 0.45);
    this.eyeX += (this.eyeTargetX - this.eyeX) * eyeAlpha;
    this.eyeY += (this.eyeTargetY - this.eyeY) * eyeAlpha;

    // 11. Blink — Gaussian envelope, variable interval.
    if (this.doubleBlink) {
      // A forced double-blink overrides the regular schedule.
      const db = this.doubleBlink;
      db.remainingMs -= dt * 1000;
      if (db.gap > 0) {
        db.gap -= dt * 1000;
        this.blinkState = 0;
      } else if (db.remainingMs > 0) {
        // Replay a fresh blink envelope.
        this.blinkTotal = tun.blinkDurationMs;
        this.blinkRemaining = db.remainingMs;
        const t01 = 1 - db.remainingMs / this.blinkTotal;
        this.blinkState = Math.exp(-Math.pow((t01 - 0.5) * 5, 2));
        db.remainingMs -= dt * 1000;
      } else {
        this.blinkState = 0;
        this.doubleBlink = null;
        // Schedule the next natural blink.
        const avg = 60_000 / Math.max(1, tun.blinkRatePerMin);
        this.nextBlinkAtMs = performance.now() + avg * (0.6 + Math.random() * 0.8);
      }
    } else if (this.blinkRemaining <= 0 && nowMs >= this.nextBlinkAtMs) {
      const avg = 60_000 / Math.max(1, tun.blinkRatePerMin);
      const jitter = avg * 0.4;
      this.nextBlinkAtMs = nowMs + avg + (Math.random() - 0.5) * 2 * jitter;
      this.blinkTotal = tun.blinkDurationMs;
      this.blinkRemaining = this.blinkTotal;
      this.blinkState = 0;
    }
    if (this.blinkRemaining > 0 && !this.doubleBlink) {
      this.blinkRemaining = Math.max(0, this.blinkRemaining - dt * 1000);
      const t01 = 1 - this.blinkRemaining / this.blinkTotal;
      this.blinkState = Math.exp(-Math.pow((t01 - 0.5) * 5, 2));
    } else if (!this.doubleBlink) {
      this.blinkState = 0;
    }

    // 12. Mouth open — smoothed toward externally driven
    //     target (TTS amplitude / viseme).
    this.mouthValue += (this.mouthTarget - this.mouthValue) * Math.min(1, dt * 8);

    // 13. Micro-expressions — random tiny mood adjustments.
    if (nowMs >= this.microExpressionNextMs && !this.expressionState) {
      const kinds: Array<"smile" | "widen" | "soften"> = ["smile", "widen", "soften"];
      const kind = kinds[Math.floor(Math.random() * kinds.length)];
      const totalMs = 600 + Math.random() * 1200;
      this.expressionState = { kind, remainingMs: totalMs, totalMs };
    }
    let expressionHappy = 0;
    let expressionRelaxed = 0;
    let expressionSurprised = 0;
    if (this.expressionState) {
      const e = this.expressionState;
      e.remainingMs -= dt * 1000;
      // Attack 30%, hold 40%, release 30%.
      const t = 1 - Math.max(0, e.remainingMs) / e.totalMs;
      let weight: number;
      if (t < 0.3) weight = t / 0.3;
      else if (t < 0.7) weight = 1;
      else weight = Math.max(0, 1 - (t - 0.7) / 0.3);
      const amp = tun.microExpressionAmplitude * weight;
      if (e.kind === "smile")   expressionHappy = amp;
      if (e.kind === "soften")  expressionRelaxed = amp * 0.6;
      if (e.kind === "widen")   expressionSurprised = amp;
      if (e.remainingMs <= 0) {
        this.expressionState = null;
        this.scheduleNextMicroExpression();
      }
    }

    // 14. Compose the base layered pose.
    const base: LayeredPose = {
      breathRatio,
      spineRoll,
      spineYaw,
      hipRoll: weight,
      hipSway: Math.sin(this.weightPhase + 0.6) * 0.012,
      chestYaw: spineYaw * 0.5,
      chestPitch: spineRoll * 0.3,
      leftShoulderYaw,
      rightShoulderYaw,
      leftArmSway,
      rightArmSway,
      leftWristFlex,
      rightWristFlex,
      neckPitch,
      neckYaw,
      headPitch,
      headYaw,
      headRoll,
      eyeX: this.eyeX,
      eyeY: this.eyeY,
      blink: this.blinkState,
      mouthOpen: this.mouthValue,
      expressionHappy,
      expressionRelaxed,
      expressionSurprised,
    };

    // 15. Compose any active overlay.
    return this.composeOverlay(base, dt, nowMs);
  }

  /** External hooks for the TTS pipeline. */
  setMouthOpen(target: number): void {
    this.mouthTarget = Math.max(0, Math.min(1, target));
  }

  getMouthOpen(): number {
    return this.mouthValue;
  }

  /** Force a double-blink (used by scheduler). */
  triggerDoubleBlink(): void {
    this.doubleBlink = { remainingMs: 240, gap: 110 };
    this.blinkTotal = 120;
    this.blinkRemaining = 120;
  }

  /** Run a one-shot overlay event. The event is added on top
   *  of the base layered pose. */
  triggerOverlay(event: SchedulerEvent): void {
    if (event.type === "blink") {
      this.triggerDoubleBlink();
      return;
    }
    const totalMs =
      event.type === "look" ? event.durationMs :
      event.type === "head_tilt" ? event.durationMs :
      event.type === "weight_shift" ? event.durationMs :
      event.type === "expression" ? event.durationMs :
      event.type === "wave" ? event.durationMs :
      1200;
    this.overlay = {
      event,
      remainingMs: totalMs,
      totalMs,
      releasing: false,
      pose: { ...NEUTRAL },
    };
  }

  /** Whether an overlay is currently active. */
  hasActiveOverlay(): boolean {
    return this.overlay !== null;
  }

  /** Tunings (read-only snapshot for diagnostics). */
  getTunings(): CompanionIdleLayerTunings { return this.tunings; }

  // -- internals --------------------------------------------------------

  private scheduleNextMicroExpression(): void {
    const t = this.currentTuning;
    const ms = (t.microExpressionInterval.minSec
      + Math.random() * (t.microExpressionInterval.maxSec - t.microExpressionInterval.minSec)) * 1000;
    this.microExpressionNextMs = performance.now() + ms;
  }

  /** Add the active overlay's pose to the base pose. */
  private composeOverlay(base: LayeredPose, dt: number, _nowMs: number): LayeredPose {
    if (!this.overlay) return base;
    const ov = this.overlay;
    ov.remainingMs -= dt * 1000;
    const t = 1 - Math.max(0, ov.remainingMs) / ov.totalMs;
    // Envelope: attack 30%, hold 40%, release 30%.
    let weight: number;
    if (t < 0.3) weight = t / 0.3;
    else if (t < 0.7) weight = 1;
    else weight = Math.max(0, 1 - (t - 0.7) / 0.3);
    // Build the overlay pose based on the event kind.
    const overlayPose: LayeredPose = { ...NEUTRAL };
    const e = ov.event;
    switch (e.type) {
      case "look": {
        overlayPose.eyeX = e.x * weight;
        overlayPose.eyeY = e.y * weight;
        overlayPose.headYaw = e.x * 0.18 * weight;
        overlayPose.headPitch = -e.y * 0.10 * weight;
        break;
      }
      case "head_tilt": {
        overlayPose.headRoll = e.roll * weight;
        overlayPose.neckYaw = e.roll * 0.2 * weight;
        break;
      }
      case "weight_shift": {
        overlayPose.hipRoll = (e.side === "right" ? 1 : -1) * 0.04 * weight;
        overlayPose.hipSway = (e.side === "right" ? -1 : 1) * 0.02 * weight;
        break;
      }
      case "expression": {
        if (e.kind === "smile")   overlayPose.expressionHappy = 0.6 * weight;
        if (e.kind === "soften")  overlayPose.expressionRelaxed = 0.5 * weight;
        if (e.kind === "widen")   overlayPose.expressionSurprised = 0.5 * weight;
        break;
      }
      case "wave": {
        // The arm is on the opposite side of the head's roll
        // (waving hand up looks natural when the head tilts
        // slightly toward the other side).
        const side = e.hand === "right" ? 1 : -1;
        const armSway = 0.4 * weight;
        if (side > 0) {
          overlayPose.rightArmSway = armSway;
          overlayPose.rightShoulderYaw = -0.25 * weight;
          overlayPose.leftArmSway = -0.05 * weight;
        } else {
          overlayPose.leftArmSway = -armSway;
          overlayPose.leftShoulderYaw = 0.25 * weight;
          overlayPose.rightArmSway = 0.05 * weight;
        }
        overlayPose.headYaw = -side * 0.06 * weight;
        overlayPose.expressionHappy = 0.35 * weight;
        break;
      }
      case "idle_pause":
        // do nothing
        break;
      case "blink":
        // Handled separately via triggerDoubleBlink.
        break;
    }
    // Composite: overlay adds on top of base for the same bone.
    return {
      breathRatio: base.breathRatio * (1 - 0) + overlayPose.breathRatio * weight,
      spineRoll: base.spineRoll + overlayPose.spineRoll,
      spineYaw: base.spineYaw + overlayPose.spineYaw,
      hipRoll: base.hipRoll + overlayPose.hipRoll,
      hipSway: base.hipSway + overlayPose.hipSway,
      chestYaw: base.chestYaw + overlayPose.chestYaw,
      chestPitch: base.chestPitch + overlayPose.chestPitch,
      leftShoulderYaw: base.leftShoulderYaw + overlayPose.leftShoulderYaw,
      rightShoulderYaw: base.rightShoulderYaw + overlayPose.rightShoulderYaw,
      leftArmSway: base.leftArmSway + overlayPose.leftArmSway,
      rightArmSway: base.rightArmSway + overlayPose.rightArmSway,
      leftWristFlex: base.leftWristFlex + overlayPose.leftWristFlex,
      rightWristFlex: base.rightWristFlex + overlayPose.rightWristFlex,
      neckPitch: base.neckPitch + overlayPose.neckPitch,
      neckYaw: base.neckYaw + overlayPose.neckYaw,
      headPitch: base.headPitch + overlayPose.headPitch,
      headYaw: base.headYaw + overlayPose.headYaw,
      headRoll: base.headRoll + overlayPose.headRoll,
      eyeX: base.eyeX + overlayPose.eyeX,
      eyeY: base.eyeY + overlayPose.eyeY,
      blink: Math.max(base.blink, overlayPose.blink),
      mouthOpen: base.mouthOpen,
      expressionHappy: Math.min(1, base.expressionHappy + overlayPose.expressionHappy),
      expressionRelaxed: Math.min(1, base.expressionRelaxed + overlayPose.expressionRelaxed),
      expressionSurprised: Math.min(1, base.expressionSurprised + overlayPose.expressionSurprised),
    };
  }
}
