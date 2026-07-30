/**
 * MicroBehaviors — a library of small, naturalistic avatar gestures
 * the AnimationController plays on top of the base idle blend.
 *
 * Spec: never loop the same animation. Every 20-60 seconds the
 * AnimationController picks one entry at random and plays it once.
 *
 * Each behavior is a *target* pose (eye + head + optional
 * expression) plus a duration envelope (attack, hold, release).
 * The AnimationController interpolates the current pose toward
 * the target over `attack`, holds for `hold`, then releases
 * over `release`. None of these override the base idle —
 * they layer on top of it.
 *
 * The library lives in code (not config) so the timings and
 * amplitudes can stay typed. A future companion could add custom
 * behaviors via `assets/companions/<id>/animations/micro_behaviors.json`
 * — the loader would extend this list at runtime.
 */

export type MicroBehaviorKind =
  | "look_left"
  | "look_right"
  | "look_at_cursor"
  | "blink_twice"
  | "posture_adjust"
  | "slight_smile"
  | "head_tilt"
  | "look_down"
  | "return_to_neutral";

export interface MicroBehaviorTarget {
  /** Look-at target. Both axes in [-1, 1] (same range as the
   *  idle eye drift). */
  eyeX: number;
  eyeY: number;
  /** Head additive rotations in radians. */
  headYaw: number;
  headPitch: number;
  headRoll: number;
  /** Expression presets (0..1). */
  expressionHappy?: number;
  expressionRelaxed?: number;
  /** Force a blink on entry, or two blinks spread over hold. */
  forceBlink?: boolean;
  forceBlinkTwice?: boolean;
}

export interface MicroBehavior {
  kind: MicroBehaviorKind;
  /** Short human description for logs. */
  label: string;
  target: MicroBehaviorTarget;
  /** Time to ramp from current → target (s). */
  attack: number;
  /** Time to hold target (s). */
  hold: number;
  /** Time to ramp back to neutral (s). */
  release: number;
}

export const MICRO_BEHAVIORS: readonly MicroBehavior[] = [
  {
    kind: "look_left",
    label: "glances to the left",
    target: { eyeX: -0.7, eyeY: 0.0, headYaw: 0.18, headPitch: 0.0, headRoll: 0.0 },
    attack: 0.6, hold: 1.4, release: 0.8,
  },
  {
    kind: "look_right",
    label: "glances to the right",
    target: { eyeX: 0.7, eyeY: 0.0, headYaw: -0.18, headPitch: 0.0, headRoll: 0.0 },
    attack: 0.6, hold: 1.4, release: 0.8,
  },
  {
    kind: "look_at_cursor",
    label: "looks at the cursor",
    target: { eyeX: 0.0, eyeY: 0.0, headYaw: 0.0, headPitch: 0.0, headRoll: 0.0 },
    attack: 0.5, hold: 1.2, release: 0.7,
  },
  {
    kind: "blink_twice",
    label: "blinks twice",
    target: {
      eyeX: 0.0, eyeY: 0.0, headYaw: 0.0, headPitch: 0.0, headRoll: 0.0,
      forceBlinkTwice: true,
    },
    attack: 0.05, hold: 0.4, release: 0.4,
  },
  {
    kind: "posture_adjust",
    label: "adjusts posture",
    target: { eyeX: 0.0, eyeY: -0.05, headYaw: 0.0, headPitch: 0.04, headRoll: -0.06 },
    attack: 0.8, hold: 1.6, release: 1.0,
  },
  {
    kind: "slight_smile",
    label: "smiles softly",
    target: {
      eyeX: 0.0, eyeY: 0.0, headYaw: 0.0, headPitch: 0.0, headRoll: 0.0,
      expressionHappy: 0.5,
    },
    attack: 0.5, hold: 2.0, release: 1.2,
  },
  {
    kind: "head_tilt",
    label: "tilts head slightly",
    target: { eyeX: 0.0, eyeY: 0.0, headYaw: 0.0, headPitch: 0.0, headRoll: 0.12 },
    attack: 0.6, hold: 1.8, release: 0.9,
  },
  {
    kind: "look_down",
    label: "looks down briefly",
    target: { eyeX: 0.0, eyeY: -0.5, headYaw: 0.0, headPitch: -0.16, headRoll: 0.0 },
    attack: 0.7, hold: 1.0, release: 0.9,
  },
] as const;

export function pickRandomBehavior(): MicroBehavior {
  const i = Math.floor(Math.random() * MICRO_BEHAVIORS.length);
  return MICRO_BEHAVIORS[i];
}
