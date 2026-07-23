/**
 * IdleSystem — natural, layered idle animation.
 *
 * Produces a layered IdleBlend each frame:
 *   1. Breathing  — skeletal chest expansion via breathRatio.
 *   2. Weight shift — hip roll via hipRoll.
 *   3. Body sway   — upper-chest yaw/pitch, arm sway.
 *   4. Head drift  — neck pitch, head yaw/roll.
 *   5. Eye drift   — subtle look-around.
 *   6. Blink       — natural intervals with Gaussian envelope.
 *
 * All motions are independent oscillators with slow, irregular
 * periods so nothing loops in a recognisable pattern.
 * No uniform body scale — feet stay planted.
 */

import type { CompanionState, IdleBlend } from "../types";

export type { IdleBlend };

interface IdleParams {
  breathPeriodSec: number;
  blinkRatePerMin: number;
  eyeDriftRangeX: number;
  eyeDriftRangeY: number;
  headSwayAmplitude: number;
}

/** Per-state target values. */
interface StateTarget {
  breathAmplitude: number;  // chest XZ scale magnitude
  blinkRate: number;        // blinks per minute
  hipRollAmplitude: number; // hip roll radians
  chestYawAmplitude: number;
  chestPitchAmplitude: number;
  armSwayAmplitude: number;
  neckPitchAmplitude: number;
  headPitch: number;
  eyeLookTargetX: number;
  eyeLookTargetY: number;
}

const TAU = 0.25; // exponential smoothing time-constant (s)

function buildStateTargets(p: IdleParams): Record<CompanionState, StateTarget> {
  return {
    idle: {
      breathAmplitude:    0.018,
      blinkRate:          p.blinkRatePerMin,
      hipRollAmplitude:   0.030,
      chestYawAmplitude:  0.018,
      chestPitchAmplitude: 0.006,
      armSwayAmplitude:   0.015,
      neckPitchAmplitude:  0.008,
      headPitch:          0.0,
      eyeLookTargetX:     0.0,
      eyeLookTargetY:     0.0,
    },
    listening: {
      breathAmplitude:    0.020,
      blinkRate:          Math.max(1, p.blinkRatePerMin * 0.65),
      hipRollAmplitude:   0.025,
      chestYawAmplitude:  0.030,
      chestPitchAmplitude: 0.008,
      armSwayAmplitude:   0.020,
      neckPitchAmplitude:  0.010,
      headPitch:          0.0,
      eyeLookTargetX:     0.22,
      eyeLookTargetY:     0.05,
    },
    thinking: {
      breathAmplitude:    0.014,
      blinkRate:          p.blinkRatePerMin * 1.3,
      hipRollAmplitude:   0.012,
      chestYawAmplitude:  0.010,
      chestPitchAmplitude: 0.005,
      armSwayAmplitude:   0.010,
      neckPitchAmplitude:  0.005,
      headPitch:          -0.10,
      eyeLookTargetX:    -0.15,
      eyeLookTargetY:    -0.20,
    },
    speaking: {
      breathAmplitude:    0.025,
      blinkRate:          p.blinkRatePerMin * 1.5,
      hipRollAmplitude:   0.035,
      chestYawAmplitude:  0.022,
      chestPitchAmplitude: 0.010,
      armSwayAmplitude:   0.025,
      neckPitchAmplitude:  0.012,
      headPitch:           0.04,
      eyeLookTargetX:     0.0,
      eyeLookTargetY:     0.10,
    },
    error: {
      breathAmplitude:    0.012,
      blinkRate:          p.blinkRatePerMin * 2.0,
      hipRollAmplitude:   0.018,
      chestYawAmplitude:  0.010,
      chestPitchAmplitude: 0.004,
      armSwayAmplitude:   0.008,
      neckPitchAmplitude:  0.004,
      headPitch:          -0.06,
      eyeLookTargetX:     0.0,
      eyeLookTargetY:    -0.15,
    },
  };
}

export class IdleSystem {
  private readonly params: IdleParams;
  private readonly stateTargets: Record<CompanionState, StateTarget>;
  private current: CompanionState = "idle";
  private target: CompanionState = "idle";
  private targetTarget: StateTarget;
  private smoothed: StateTarget;

  // Phase accumulators — each a distinct irrational-ish period
  // so the combined motion never falls into a visible loop.
  private breathPhase     = 0;
  private hipPhase        = Math.random() * Math.PI * 2;
  private chestYawPhase   = Math.random() * Math.PI * 2;
  private chestPitchPhase = Math.random() * Math.PI * 2;
  private armPhase       = Math.random() * Math.PI * 2;
  private neckPhase      = Math.random() * Math.PI * 2;

  // Blink state
  private blinkState    = 0;
  private blinkRemaining = 0;
  private nextBlinkMs   = 0;
  private blinkDurationMs = 110; // realistic natural blink

  // Eye drift — independent slow oscillator
  private eyeX         = 0;
  private eyeY         = 0;
  private eyeNextShift = 0;

  constructor(params: IdleParams) {
    this.params = params;
    this.stateTargets = buildStateTargets(params);
    this.targetTarget = { ...this.stateTargets.idle };
    this.smoothed    = { ...this.stateTargets.idle };
    // Stagger the first blink so it doesn't always fire immediately.
    this.nextBlinkMs = performance.now() + 2000 + Math.random() * 3000;
  }

  setState(state: CompanionState): void {
    if (this.target === state) return;
    this.target = state;
    this.targetTarget = this.stateTargets[state];
    this.eyeNextShift = 0;
  }

  currentState(): CompanionState { return this.current; }
  targetState(): CompanionState { return this.target; }

  tick({ dt, nowSec }: { dt: number; nowSec: number }): IdleBlend {
    // 1. Smooth the state targets.
    const alpha = 1 - Math.exp(-dt / TAU);
    for (const key of Object.keys(this.smoothed) as (keyof StateTarget)[]) {
      this.smoothed[key] += (this.targetTarget[key] - this.smoothed[key]) * alpha;
    }
    if (this.current !== this.target) {
      const remaining = Object.values(this.smoothed).reduce(
        (acc, v, i) =>
          acc + Math.abs(v - (Object.values(this.targetTarget) as number[])[i]),
        0,
      );
      if (remaining < 0.005) this.current = this.target;
    }

    // 2. Skeletal breathing — chest XZ scale.  Sine → 1+amplitude at
    //    peak, 1-amplitude at trough.  No overall body scale change.
    const breathRate = 2 * Math.PI / this.params.breathPeriodSec;
    this.breathPhase += dt * breathRate;
    const breathRatio = 1 + Math.sin(this.breathPhase) * this.smoothed.breathAmplitude;

    // 3. Hip roll — weight shift left/right.
    const hipFreq = 0.22 + Math.sin(nowSec * 0.07) * 0.03; // ~13-19s period, drifting
    this.hipPhase += dt * hipFreq * Math.PI * 2;
    const hipRoll = Math.sin(this.hipPhase) * this.smoothed.hipRollAmplitude;

    // 4. Upper chest — tiny yaw sway + pitch.
    const chestYawFreq = 0.38 + Math.sin(nowSec * 0.05) * 0.05;
    this.chestYawPhase += dt * chestYawFreq * Math.PI * 2;
    const chestYaw = Math.sin(this.chestYawPhase) * this.smoothed.chestYawAmplitude;

    const chestPitchFreq = 0.30 + Math.sin(nowSec * 0.06) * 0.04;
    this.chestPitchPhase += dt * chestPitchFreq * Math.PI * 2;
    const chestPitch = Math.sin(this.chestPitchPhase) * this.smoothed.chestPitchAmplitude;

    // 5. Arm sway — independent, slightly slower.
    const armFreq = 0.18 + Math.sin(nowSec * 0.04) * 0.03;
    this.armPhase += dt * armFreq * Math.PI * 2;
    const armSway = Math.sin(this.armPhase) * this.smoothed.armSwayAmplitude;

    // 6. Neck micro-movement — independent very-slow oscillator.
    const neckFreq = 0.12 + Math.sin(nowSec * 0.03) * 0.02;
    this.neckPhase += dt * neckFreq * Math.PI * 2;
    const neckPitch = Math.sin(this.neckPhase) * this.smoothed.neckPitchAmplitude;

    // 7. Head sway + pitch base.
    const headSwayFreq = 0.45 + Math.sin(nowSec * 0.08) * 0.07;
    const headSway = Math.sin(nowSec * headSwayFreq) * this.smoothed.chestYawAmplitude;
    const headPitch = this.smoothed.headPitch + neckPitch;

    // 8. Eye drift — very slow, with smooth lerp.
    if (nowSec * 1000 >= this.eyeNextShift) {
      const basePeriod = 4000 + Math.random() * 4000; // 4-8s between shifts
      this.eyeNextShift = nowSec * 1000 + basePeriod;
      const tX = (Math.random() * 2 - 1) * this.params.eyeDriftRangeX;
      const tY = (Math.random() * 2 - 1) * this.params.eyeDriftRangeY;
      this.eyeX = tX;
      this.eyeY = tY;
    }
    const eyeAlpha = 1 - Math.exp(-dt / 0.6);
    const targetEX = this.smoothed.eyeLookTargetX;
    const targetEY = this.smoothed.eyeLookTargetY;
    const lerpEX = this.eyeX + (targetEX - this.eyeX) * eyeAlpha;
    const lerpEY = this.eyeY + (targetEY - this.eyeY) * eyeAlpha;

    // 9. Natural blink — Gaussian envelope, variable interval.
    const nowMs = nowSec * 1000;
    if (this.blinkRemaining <= 0 && nowMs >= this.nextBlinkMs) {
      // Schedule next blink: average interval with ±40% jitter.
      const avgIntervalMs = 60000 / Math.max(1, this.smoothed.blinkRate);
      const jitter = avgIntervalMs * 0.4;
      this.nextBlinkMs = nowMs + avgIntervalMs + (Math.random() - 0.5) * 2 * jitter;
      this.blinkRemaining = this.blinkDurationMs;
    }
    if (this.blinkRemaining > 0) {
      this.blinkRemaining = Math.max(0, this.blinkRemaining - dt * 1000);
      // Gaussian blink curve: peaks at 0.5 of the duration.
      const t = 1 - this.blinkRemaining / this.blinkDurationMs;
      this.blinkState = Math.exp(-Math.pow((t - 0.5) * 5, 2));
    } else {
      this.blinkState = 0;
    }

    return {
      breathRatio:     breathRatio,
      hipRoll,
      upperChestYaw:  chestYaw,
      upperChestPitch: chestPitch,
      armSway,
      blink:          this.blinkState,
      headSway,
      headPitch,
      weightShift:    hipRoll,  // kept for legacy compat
      eyeShiftX:      lerpEX,
      eyeShiftY:      lerpEY,
    };
  }
}
