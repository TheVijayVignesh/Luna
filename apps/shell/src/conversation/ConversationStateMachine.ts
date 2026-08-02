/**
 * ConversationStateMachine — deterministic FSM over ConversationState.
 *
 * Phase 5.1. Owns nothing but the current state and the allowed
 * transitions. Pure: no side effects, no I/O. The ConversationManager
 * listens to `state_changed` events and decides what to do with
 * them (hint an animation, push to the speech bubble, etc).
 *
 * The transition matrix is the source of truth for what the
 * companion can do. Adding a new state means adding it to the
 * `TRANSITIONS` map. Unspecified transitions are illegal and
 * will throw at runtime — that is intentional; we want to know
 * when a future subsystem asks for a transition we haven't
 * thought through.
 *
 * The state machine also supports cancellation tokens. A
 * cancellation token is a monotonically-increasing number
 * attached to a turn. A `transition` call with a stale token
 * is a no-op — that is how barge-in works: the LLM is still
 * streaming, the user speaks, the manager increments the
 * cancellation token, and the LLM's late `tts_requested`
 * events from the previous turn are silently dropped.
 */

import type { ConversationState } from "./types";

/** What triggered a transition. Used for diagnostics and to
 *  distinguish "user-driven" (e.g. wake word) from "system-
 *  driven" (e.g. silence timeout). */
export type TransitionTrigger =
  | "wake_word"          // wake detector fired
  | "user_speech_start"  // VAD detected speech start
  | "user_speech_end"    // VAD/silence timeout
  | "llm_first_token"    // first LLM token arrived (legacy)
  | "llm_completed"      // LLM stream ended (legacy)
  | "llm_error"          // LLM error (legacy)
  | "claude_code_first_token" // first Claude Code token arrived
  | "claude_code_error"   // Claude Code error
  | "tts_started"        // first TTS audio chunk
  | "tts_completed"      // TTS finished
  | "tts_error"          // TTS error
  | "interrupt"          // barge-in
  | "manual"             // debug / API
  | "mute"               // mute toggle
  | "unmute"             // unmute toggle
  | "sleep"              // sleep toggle
  | "wake_up"            // sleep toggle off
  | "connect"            // backend connected
  | "disconnect"         // backend disconnected
  | "error";             // error catch-all

/** Allowed transitions. The key is the source state; the value
 *  is the set of allowed destination states. A state may
 *  transition to itself (e.g. Speaking → Speaking on every
 *  tts_audio chunk). Transitions to the same state are
 *  silently dropped by the state machine — they don't fire a
 *  `state_changed` event. */
const TRANSITIONS: Record<ConversationState, ReadonlySet<ConversationState>> = {
  Idle:              new Set<ConversationState>(["WakeDetected", "Listening", "Muted", "Sleeping", "Error", "Disconnected"]),
  WakeDetected:      new Set<ConversationState>(["Listening", "Idle", "Error"]),
  Listening:         new Set<ConversationState>(["Thinking", "Interrupted", "Idle", "Muted", "Error", "Disconnected"]),
  Thinking:          new Set<ConversationState>(["Speaking", "Interrupted", "Idle", "Muted", "Error", "Disconnected"]),
  Speaking:          new Set<ConversationState>(["Interrupted", "Idle", "Error", "Disconnected"]),
  Interrupted:       new Set<ConversationState>(["Listening", "Idle", "Error", "Disconnected"]),
  Muted:             new Set<ConversationState>(["Idle", "Listening", "Error", "Disconnected"]),
  Sleeping:          new Set<ConversationState>(["Idle", "WakeDetected", "Listening", "Error", "Disconnected"]),
  Error:             new Set<ConversationState>(["Idle", "Disconnected"]),
  Disconnected:      new Set<ConversationState>(["Idle", "Error"]),
  // Future states — same matrix shape, but no impl yet.
  ScreenUnderstanding: new Set<ConversationState>(["Idle", "Error"]),
  ToolExecution:       new Set<ConversationState>(["Idle", "Error"]),
  Planning:            new Set<ConversationState>(["Idle", "Error"]),
  Coding:              new Set<ConversationState>(["Idle", "Error"]),
};

/** A cancellation token. Every turn increments the global
 *  generation id. Subsystems compare the generation id on
 *  any incoming event against the manager's current id and
 *  drop stale events. */
export class CancellationToken {
  private static nextId = 1;
  readonly id: number;

  constructor() {
    this.id = CancellationToken.nextId++;
  }

  static fresh(): CancellationToken {
    return new CancellationToken();
  }
}

/** Result of a `transition` call. */
export type TransitionResult =
  | { ok: true; from: ConversationState; to: ConversationState; generation: number }
  | { ok: false; reason: "illegal_transition"; from: ConversationState; to: ConversationState }
  | { ok: false; reason: "stale_generation"; from: ConversationState; to: ConversationState; generation: number; currentGeneration: number };

/** Internal listener shape. */
export type ConversationStateListener = (
  from: ConversationState,
  to: ConversationState,
  trigger: TransitionTrigger,
  at: number,
) => void;

export class ConversationStateMachine {
  private _state: ConversationState = "Idle";
  private _generation: number = 0;
  private readonly _listeners = new Set<ConversationStateListener>();

  /** Current state. Read-only. */
  get state(): ConversationState {
    return this._state;
  }

  /** Current turn generation. Every successful transition
   *  into Listening/Thinking/Speaking/Interrupted increments
   *  the generation. Subsystems use it to drop stale events. */
  get generation(): number {
    return this._generation;
  }

  /** Subscribe to state changes. Returns an unsubscribe
   *  function. Listeners fire only on actual transitions
   *  (not on no-op same-state transitions). */
  subscribe(listener: ConversationStateListener): () => void {
    this._listeners.add(listener);
    return () => {
      this._listeners.delete(listener);
    };
  }

  /** Attempt a transition. Returns a `TransitionResult`. If
   *  the destination is the same as the current state, this
   *  is a no-op and returns `ok: true` with from === to
   *  (no listener fires). */
  transition(
    to: ConversationState,
    trigger: TransitionTrigger,
    expectedGeneration?: number,
    nowMs: number = performance.now(),
  ): TransitionResult {
    if (expectedGeneration !== undefined && expectedGeneration !== this._generation) {
      return { ok: false, reason: "stale_generation", from: this._state, to, generation: expectedGeneration, currentGeneration: this._generation };
    }
    if (this._state === to) {
      return { ok: true, from: this._state, to: this._state, generation: this._generation };
    }
    const allowed = TRANSITIONS[this._state];
    if (!allowed || !allowed.has(to)) {
      return { ok: false, reason: "illegal_transition", from: this._state, to };
    }
    const from = this._state;
    this._state = to;
    // Every Listening/Thinking/Speaking/Interrupted transition
    // counts as a new "turn." A user interrupt + restart
    // increments again.
    const isActiveTurn = to === "Listening" || to === "Thinking" || to === "Speaking" || to === "Interrupted";
    if (isActiveTurn) this._generation += 1;
    for (const l of this._listeners) {
      try {
        l(from, to, trigger, nowMs);
      } catch (err) {
        // Listeners must not throw; a broken listener must
        // not break the state machine.
        console.error("[conversation] state listener threw:", err);
      }
    }
    return { ok: true, from, to, generation: this._generation };
  }

  /** Force the state without checking the transition matrix.
   *  Used by the disconnect / error recovery paths where
   *  "the matrix says no but we have no choice." Logs a
   *  warning so the broken transition is visible. */
  forceState(to: ConversationState, trigger: TransitionTrigger, nowMs: number = performance.now()): void {
    const from = this._state;
    this._state = to;
    console.warn(`[conversation] forced state ${from} → ${to} (${trigger})`);
    for (const l of this._listeners) {
      try {
        l(from, to, trigger, nowMs);
      } catch (err) {
        console.error("[conversation] state listener threw:", err);
      }
    }
  }

  /** Reset to Idle. Used on dispose / re-init. */
  reset(): void {
    this._state = "Idle";
    this._generation = 0;
  }
}
