/**
 * IdleStateMachine — drives the avatar's idle motion from a
 * pool of authored VRMAs, crossfading between them on a
 * weighted random schedule.
 *
 * Replaces the earlier single-looping-base-clip model where the
 * avatar visibly repeated one animation forever. With a library
 * of 6-10 short loops and weighted random selection between
 * them, the avatar looks like it's making natural choices
 * rather than running on a treadmill.
 *
 * Mechanics:
 *   - The machine is in exactly one `currentState` at a time.
 *   - Each state has a pool of `clips` (filenames) and the
 *     machine picks one at random on entry. The clip plays on
 *     loop until the state expires.
 *   - When the state expires, the machine picks the next state
 *     via weighted random selection over all OTHER states
 *     (never the same state twice in a row). The machine also
 *     re-picks a random clip from the new state's pool.
 *   - On every transition, the machine emits a `transition`
 *     event with the new clip, the previous clip, and the
 *     fade-in / fade-out durations. The AnimationController
 *     uses that to drive a crossfade in the AnimationMixer.
 *
 * The machine does NOT touch the mixer itself — it just
 * announces what should be playing. The AnimationController
 * owns the mixer crossfade and the procedural layered system.
 *
 * Why random durations:
 *   A fixed-duration state would make the user notice the loop
 *   ("it's been 30s, time to switch"). With random durations
 *   in a wide range, the user can't predict when a transition
 *   will happen, and consecutive transitions are unlikely to
 *   follow a recognisable pattern.
 *
 * Why exclude the current state from the next pick:
 *   Transitioning to the same state (with a different clip)
 *   would be visually similar to a no-op — the same crossfade
 *   envelope, the same character. Forcing a different state
 *   guarantees visible variety in every transition.
 *
 * Repetition minimisation:
 *   - Random weighted selection (not a fixed sequence)
 *   - Random clip within each state's pool
 *   - Random duration in a wide range
 *   - Never the same state twice in a row
 *   - 6-10 different clips across 4-6 states → combinatorially
 *     many possible sequences
 *
 * Future extension — speech states:
 *   The machine exposes a `forceState(name)` method so the
 *   AnimationController can override the next pick when the
 *   brain enters listening / thinking / speaking. The
 *   `setMoodHint` is a future hook for the same purpose.
 */
import type {
  IdleState,
  IdleStateMachineConfig,
} from "../types";

/** What the state machine emits each tick. */
export interface IdleTickResult {
  /** True when the machine just transitioned to a new state.
   *  The AnimationController uses this flag to trigger the
   *  crossfade in the mixer. False on every other tick. */
  transitioned: boolean;
  /** Filename of the clip that should currently be at weight 1
   *  (e.g. "animations/cool.vrma"). Resolved to a URL by the
   *  ConfigurationManager; the slot name is the basename. */
  currentClip: string;
  /** Filename of the clip that was at weight 1 in the previous
   *  state (i.e. the one to fade out). Null on the first frame
   *  after construction. */
  previousClip: string | null;
  /** Crossfade-in duration (seconds). */
  fadeInSec: number;
  /** Crossfade-out duration (seconds). */
  fadeOutSec: number;
  /** The current state config (for diagnostics). */
  currentState: IdleState;
}

export class IdleStateMachine {
  private readonly config: IdleStateMachineConfig;
  private readonly statesByName: Map<string, IdleState>;
  private currentState: IdleState;
  private currentClipIndex: number = 0;
  private previousClipIndex: number = -1;
  /** Reference time. Anchored to the first tick's time on
   *  construction + first call, so loading time is absorbed
   *  cleanly. The state machine treats the renderer's
   *  `nowSec` as an absolute clock and measures elapsed time
   *  relative to this. */
  private refTimeSec: number | null = null;
  private stateStartTime: number = 0;
  private stateDuration: number;
  private forceNextState: string | null = null;
  /** When set, the machine is "held" in this state: it does NOT expire
   *  on its duration and the weighted-random next pick is suppressed.
   *  Used while the avatar is speaking / listening / thinking so the
   *  conversational animation is the PRIMARY motion (idle never takes
   *  over mid-sentence). Cleared by `releaseHold()`. */
  private heldState: string | null = null;

  constructor(config: IdleStateMachineConfig) {
    this.config = config;
    this.statesByName = new Map();
    for (const s of config.states) {
      this.statesByName.set(s.name, s);
    }
    const initialName = config.initialState ?? config.states[0]?.name;
    if (!initialName || !this.statesByName.has(initialName)) {
      throw new Error(
        `IdleStateMachine: initial state "${initialName}" not found in declared states [${config.states.map((s) => s.name).join(", ")}]`,
      );
    }
    this.currentState = this.statesByName.get(initialName)!;
    this.currentClipIndex = this.pickClipIndex(this.currentState);
    this.stateDuration = this.randomDuration(this.currentState);
  }

  /** Current state (for diagnostics + AnimationController). */
  getCurrentState(): IdleState { return this.currentState; }

  /** Current clip filename. */
  getCurrentClip(): string { return this.currentState.clips[this.currentClipIndex]; }

  /** Previous clip filename, or null if no transition has happened. */
  getPreviousClip(): string | null {
    if (this.previousClipIndex < 0) return null;
    return this.currentState.clips[this.previousClipIndex];
  }

  /** Hint the next state — used by the brain when entering
   *  listening / thinking / speaking. The next `tick()` will
   *  force-transition to this state if it's set. Hint is
   *  one-shot (cleared after the transition). */
  hintNextState(name: string): void {
    if (this.statesByName.has(name)) this.forceNextState = name;
  }

  /** Hold the machine in a named conversational state. While held the
   *  machine does not expire on its duration and the weighted-random
   *  next-state selection is suppressed — the state (e.g. a talking
   *  animation) stays the PRIMARY motion. Safe to call repeatedly with
   *  the same name. No-op if the state isn't declared. */
  holdState(name: string): void {
    if (!this.statesByName.has(name)) return;
    this.heldState = name;
    this.forceNextState = name;
  }

  /** Release the hold. The machine resumes normal idle ticking (the
   *  next natural transition returns to the weighted-random pool). */
  releaseHold(): void {
    this.heldState = null;
    if (this.forceNextState !== null && this.statesByName.has(this.forceNextState)) {
      // If we're currently held in a conversational state and release
      // with a hint already queued, keep the hint (e.g. return to
      // "relaxed" after speech). Otherwise clear it so idle resumes.
      return;
    }
    this.forceNextState = null;
  }

  /** Whether the machine is currently held in a conversational state. */
  isHeld(): boolean {
    return this.heldState !== null;
  }

  /** Per-frame tick. Returns a tick result describing the
   *  current clip + any transition that just happened. The
   *  caller's `nowSec` should be the renderer's clock
   *  (consistent across frames). The first tick anchors the
   *  reference time; subsequent ticks measure elapsed time
   *  from that anchor. */
  tick(nowSec: number): IdleTickResult {
    if (this.refTimeSec === null) {
      // First tick — anchor the reference + state start
      // times to the current value. This makes the first
      // state last its declared duration regardless of how
      // long loading took.
      this.refTimeSec = nowSec;
      this.stateStartTime = nowSec;
    }
    const elapsed = nowSec - this.stateStartTime;
    // Transition trigger: duration expired OR external hint. While the
    // machine is HELD (speaking / listening / thinking) the duration
    // never expires — the conversational state is the primary motion and
    // idle must not take over mid-sentence. Only an explicit
    // releaseHold() + hint (or a new hold) can change the state.
    const externalHint = this.forceNextState;
    this.forceNextState = null;
    const stateExpired = this.heldState === null && elapsed >= this.stateDuration;
    const hintDifferentFromCurrent = externalHint !== null && externalHint !== this.currentState.name;
    if (stateExpired || hintDifferentFromCurrent) {
      // Pick the next state.
      const next = hintDifferentFromCurrent
        ? this.statesByName.get(externalHint!)!
        : this.pickNextState();
      const prev = this.currentState;
      this.previousClipIndex = this.currentClipIndex;
      this.currentState = next;
      this.currentClipIndex = this.pickClipIndex(next);
      this.stateStartTime = nowSec;
      this.stateDuration = this.randomDuration(next);
      return {
        transitioned: true,
        currentClip: this.getCurrentClip(),
        previousClip: prev.clips[this.previousClipIndex],
        fadeInSec: next.fadeInSec ?? this.config.defaultCrossfadeSec ?? 0.6,
        fadeOutSec: prev.fadeOutSec ?? this.config.defaultCrossfadeSec ?? 0.6,
        currentState: next,
      };
    }
    return {
      transitioned: false,
      currentClip: this.getCurrentClip(),
      previousClip: this.previousClipIndex < 0
        ? null
        : this.currentState.clips[this.previousClipIndex],
      fadeInSec: 0,
      fadeOutSec: 0,
      currentState: this.currentState,
    };
  }

  // -- internals -------------------------------------------------------

  private pickClipIndex(state: IdleState): number {
    if (state.clips.length === 0) {
      throw new Error(
        `IdleStateMachine: state "${state.name}" declares no clips`,
      );
    }
    return Math.floor(Math.random() * state.clips.length);
  }

  private randomDuration(state: IdleState): number {
    const [lo, hi] = state.durationSec;
    return lo + Math.random() * Math.max(0, hi - lo);
  }

  /** Weighted random selection over all OTHER states. Never the
   *  same state twice in a row. */
  private pickNextState(): IdleState {
    if (this.config.states.length === 1) return this.currentState;
    const candidates: { state: IdleState; weight: number }[] = [];
    let total = 0;
    for (let i = 0; i < this.config.states.length; i++) {
      const s = this.config.states[i];
      if (s === this.currentState) continue;
      candidates.push({ state: s, weight: s.weight });
      total += s.weight;
    }
    if (total <= 0 || candidates.length === 0) return this.currentState;
    let r = Math.random() * total;
    for (const c of candidates) {
      r -= c.weight;
      if (r <= 0) return c.state;
    }
    return candidates[candidates.length - 1].state;
  }
}
