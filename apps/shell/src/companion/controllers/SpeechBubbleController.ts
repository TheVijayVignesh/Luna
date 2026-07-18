/**
 * SpeechBubbleController — owns the state of the on-screen
 * speech bubble.
 *
 * The controller is UI-agnostic. It exposes a `subscribe`
 * method that returns the current state + a listener, so any
 * view (React, plain DOM, even canvas) can render the bubble.
 *
 * Behaviour:
 *   - `show(text)` — fade in, set text, start the auto-hide
 *     timer.
 *   - `hide()` — fade out, clear text.
 *   - Long text is truncated to `maxChars` with an ellipsis
 *     so the bubble never dominates the screen.
 *   - A safety timer (`maxLifetimeMs`) auto-hides the bubble
 *     even if TtsEnd never fires (e.g. TTS engine crash).
 *
 * The controller is driven by the brain's TTS events. The
 * App.tsx wiring calls `show(text)` on TtsStart, `hide()` on
 * TtsEnd.
 */

import type { CompanionBubbleConfig } from "../types";

export interface SpeechBubbleState {
  visible: boolean;
  text: string;
  /** 0..1 — the current opacity. The view drives a CSS
   *  transition between opacity targets; the controller
   *  just emits the target. */
  opacityTarget: number;
  /** ms timestamp at which the controller will auto-hide
   *  the bubble even without an explicit hide() call. */
  autoHideAt: number;
}

const DEFAULT_STATE: SpeechBubbleState = {
  visible: false,
  text: "",
  opacityTarget: 0,
  autoHideAt: 0,
};

export class SpeechBubbleController {
  private readonly config: CompanionBubbleConfig;
  private state: SpeechBubbleState = { ...DEFAULT_STATE };
  private listeners: Array<(s: SpeechBubbleState) => void> = [];
  private fadeInTimer: number | null = null;
  private fadeOutTimer: number | null = null;
  private safetyTimer: number | null = null;

  constructor(config: CompanionBubbleConfig) {
    this.config = config;
  }

  getState(): SpeechBubbleState {
    return this.state;
  }

  subscribe(fn: (s: SpeechBubbleState) => void): () => void {
    this.listeners.push(fn);
    fn(this.state);
    return () => {
      this.listeners = this.listeners.filter((l) => l !== fn);
    };
  }

  /** Show the bubble with the given text. Cancels any in-flight
   *  fade-out so a quick start-end-start sequence doesn't blink. */
  show(text: string): void {
    this.clearTimers();
    const truncated = this.truncate(text, this.config.maxChars);
    this.state = {
      visible: true,
      text: truncated,
      opacityTarget: 1,
      autoHideAt: performance.now() + this.config.maxLifetimeMs,
    };
    this.notify();
    if (this.fadeInTimer !== null) {
      window.clearTimeout(this.fadeInTimer);
    }
    this.fadeInTimer = window.setTimeout(() => {
      this.fadeInTimer = null;
    }, this.config.fadeInMs);
    this.safetyTimer = window.setTimeout(() => {
      this.safetyTimer = null;
      this.hide();
    }, this.config.maxLifetimeMs);
  }

  /** Hide the bubble. */
  hide(): void {
    this.clearTimers();
    this.state = { ...this.state, opacityTarget: 0, autoHideAt: 0 };
    this.notify();
    if (this.fadeOutTimer !== null) {
      window.clearTimeout(this.fadeOutTimer);
    }
    this.fadeOutTimer = window.setTimeout(() => {
      this.fadeOutTimer = null;
      this.state = { ...DEFAULT_STATE };
      this.notify();
    }, this.config.fadeOutMs);
  }

  dispose(): void {
    this.clearTimers();
    this.listeners = [];
  }

  private clearTimers(): void {
    if (this.fadeInTimer !== null) {
      window.clearTimeout(this.fadeInTimer);
      this.fadeInTimer = null;
    }
    if (this.fadeOutTimer !== null) {
      window.clearTimeout(this.fadeOutTimer);
      this.fadeOutTimer = null;
    }
    if (this.safetyTimer !== null) {
      window.clearTimeout(this.safetyTimer);
      this.safetyTimer = null;
    }
  }

  private notify(): void {
    for (const fn of this.listeners) fn(this.state);
  }

  private truncate(text: string, maxChars: number): string {
    if (text.length <= maxChars) return text;
    // Trim to (maxChars - 1) and append an ellipsis. The view
    // does line wrapping; we only bound the total characters.
    return text.slice(0, Math.max(0, maxChars - 1)) + "…";
  }
}
