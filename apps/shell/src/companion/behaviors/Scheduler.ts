/**
 * Scheduler — picks the next micro-action and triggers it.
 *
 * Replaces the older "pick a random behavior every 20-60s"
 * loop. The new scheduler builds a *sequence* of events that
 * together feel organic:
 *
 *   1. After a random delay (3-12s), fire a "blink".
 *   2. After 1.5-3.5s, fire a small "look" (eye saccade
 *      becomes a glance with head movement).
 *   3. After 4-9s, fire a "head_tilt" or "weight_shift".
 *   4. After 2-5s, fire a "blink" again.
 *   5. After 6-15s, fire an "expression" (smile, soften, widen).
 *   6. Occasionally (every ~30-60s) fire a "wave" overlay.
 *   7. Sometimes insert an "idle_pause" with a longer quiet
 *      period, so the avatar doesn't feel scripted.
 *
 * The scheduler is state-aware: in the "speaking" state it
 * suppresses most non-essential events (so the avatar doesn't
 * "wave" while talking); in "thinking" it lowers the random
 * event rate and biases toward "look" events that suggest
 * contemplation.
 *
 * The scheduler emits `SchedulerEvent`s; the AnimationController
 * routes them either to a VRMA overlay (via the
 * AnimationMixerManager) or to the procedural LayeredIdle
 * overlay system.
 */

import type { CompanionState, SchedulerEvent } from "../types";

export type SchedulerListener = (event: SchedulerEvent) => void;

interface ScheduleEntry {
  /** ms from "now" to fire this event. */
  dueMs: number;
  /** Event to fire. */
  event: SchedulerEvent;
}

const MIN_DELAY_MS = 1500;
const MAX_DELAY_MS = 12_000;

export class Scheduler {
  private queue: ScheduleEntry[] = [];
  private currentState: CompanionState = "idle";
  private listeners: SchedulerListener[] = [];
  private startedAtMs = 0;
  private lastWaveMs = 0;

  constructor() {
    this.startedAtMs = performance.now();
    this.lastWaveMs = this.startedAtMs;
    this.seed();
  }

  /** Add a listener that gets called whenever the scheduler
   *  fires an event. */
  onEvent(fn: SchedulerListener): () => void {
    this.listeners.push(fn);
    return () => {
      const i = this.listeners.indexOf(fn);
      if (i >= 0) this.listeners.splice(i, 1);
    };
  }

  /** Set the state. Drops all queued events and reseeds. */
  setState(state: CompanionState): void {
    if (this.currentState === state) return;
    this.currentState = state;
    this.queue.length = 0;
    this.seed();
  }

  /** Per-frame tick. Fires any events whose due time has
   *  passed and re-schedules them. */
  tick(nowSec: number): void {
    const nowMs = nowSec * 1000;
    if (this.queue.length === 0) {
      // Safety: keep the queue alive.
      this.seed();
    }
    // Drain all due events.
    while (this.queue.length > 0 && this.queue[0].dueMs <= nowMs) {
      const entry = this.queue.shift()!;
      // For 'speaking' state, only fire 'blink' and 'look'
      // events. Other events would compete with lip-sync.
      if (this.currentState === "speaking") {
        if (entry.event.type !== "blink" && entry.event.type !== "look") {
          // Re-schedule and continue.
          this.enqueue(entry.event, this.delayFor(entry.event));
          continue;
        }
      }
      for (const fn of this.listeners) fn(entry.event);
    }
  }

  dispose(): void {
    this.queue.length = 0;
    this.listeners.length = 0;
  }

  // -- internals --------------------------------------------------------

  private seed(): void {
    // Initial seed: 1 blink in 1.5-4s, then a sequence.
    this.enqueue({ type: "blink" }, 1500 + Math.random() * 2500);
  }

  /** Enqueue an event with the minimum sensible delay. */
  private enqueue(event: SchedulerEvent, delayMs: number): void {
    const dueMs = performance.now() + Math.max(MIN_DELAY_MS, Math.min(MAX_DELAY_MS, delayMs));
    this.queue.push({ dueMs, event });
    this.queue.sort((a, b) => a.dueMs - b.dueMs);
  }

  /** Per-event-type delay range. */
  private delayFor(event: SchedulerEvent): number {
    if (this.currentState === "thinking") {
      // Slower, more contemplative rhythm.
      switch (event.type) {
        case "blink":         return 3500 + Math.random() * 4000;
        case "look":          return 3000 + Math.random() * 5000;
        case "head_tilt":     return 5000 + Math.random() * 6000;
        case "weight_shift":  return 5000 + Math.random() * 7000;
        case "expression":    return 6000 + Math.random() * 9000;
        case "wave":          return 20_000 + Math.random() * 25_000;
        default:              return 5000 + Math.random() * 5000;
      }
    }
    if (this.currentState === "listening") {
      // More frequent glances, fewer gestures.
      switch (event.type) {
        case "blink":         return 2500 + Math.random() * 3000;
        case "look":          return 2000 + Math.random() * 3000;
        case "head_tilt":     return 4000 + Math.random() * 5000;
        case "weight_shift":  return 5000 + Math.random() * 6000;
        case "expression":    return 4000 + Math.random() * 7000;
        case "wave":          return 25_000 + Math.random() * 30_000;
        default:              return 3000 + Math.random() * 4000;
      }
    }
    if (this.currentState === "error") {
      // Apologetic — more blinks, less expression.
      switch (event.type) {
        case "blink":         return 1800 + Math.random() * 2000;
        case "look":          return 2200 + Math.random() * 3500;
        case "head_tilt":     return 3000 + Math.random() * 4000;
        case "weight_shift":  return 5000 + Math.random() * 6000;
        case "expression":    return 6000 + Math.random() * 8000;
        case "wave":          return 60_000;     // never wave on error
        default:              return 3000 + Math.random() * 3000;
      }
    }
    // idle / speaking (with speaking filtered at emit time)
    switch (event.type) {
      case "blink":         return 2500 + Math.random() * 3500;
      case "look":          return 2500 + Math.random() * 4000;
      case "head_tilt":     return 4500 + Math.random() * 5000;
      case "weight_shift":  return 6000 + Math.random() * 8000;
      case "expression":    return 5000 + Math.random() * 7000;
      case "wave":          return 15_000 + Math.random() * 25_000;
      default:              return 3000 + Math.random() * 5000;
    }
  }

  /** After an event fires, schedule the next one. The
   *  scheduler chains events with varied types so the
   *  sequence never feels like a loop. */
  chainNext(_previous: SchedulerEvent): void {
    // Skip the wave event unless enough time has passed.
    const nowMs = performance.now();
    const canWave = nowMs - this.lastWaveMs > 25_000;
    // Decision tree — weighted random walk.
    const r = Math.random();
    let next: SchedulerEvent;
    if (r < 0.30) {
      next = { type: "blink" };
    } else if (r < 0.55) {
      // Look — small saccade-style glance.
      const x = (Math.random() * 2 - 1) * 0.6;
      const y = (Math.random() * 2 - 1) * 0.3;
      next = { type: "look", x, y, durationMs: 1200 + Math.random() * 800 };
    } else if (r < 0.70) {
      next = { type: "head_tilt", roll: (Math.random() < 0.5 ? -1 : 1) * (0.05 + Math.random() * 0.08), durationMs: 1400 + Math.random() * 800 };
    } else if (r < 0.85) {
      next = { type: "weight_shift", side: Math.random() < 0.5 ? "left" : "right", durationMs: 2200 + Math.random() * 1500 };
    } else if (r < 0.93) {
      const kinds: Array<"smile" | "widen" | "soften"> = ["smile", "widen", "soften"];
      next = { type: "expression", kind: kinds[Math.floor(Math.random() * kinds.length)], durationMs: 1000 + Math.random() * 1200 };
    } else if (canWave) {
      next = { type: "wave", hand: Math.random() < 0.5 ? "left" : "right", durationMs: 1500 };
      this.lastWaveMs = nowMs;
    } else {
      // Idle pause — no event, just a longer quiet gap.
      // We schedule a "blink" with a longer delay.
      this.enqueue({ type: "blink" }, 4500 + Math.random() * 5500);
      return;
    }
    this.enqueue(next, this.delayFor(next));
  }
}
