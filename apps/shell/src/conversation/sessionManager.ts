/**
 * ConversationSessionManager — continuous-conversation session lifecycle.
 *
 * Phase 6. Without this, the user must say the wake phrase before every
 * single request ("hey assistant" → question → answer → "hey assistant" → …).
 * That is not how a real companion behaves.
 *
 * The session manager owns ONE rule:
 *
 *   Once a conversation session is Active, the user speaks naturally and
 *   no wake phrase is required. Every user interaction (wake word, VAD
 *   speech, STT partial/final) resets the inactivity timer. If the user
 *   goes quiet for `timeoutMs`, the session expires and the wake phrase
 *   is required again.
 *
 * Lifecycle:
 *
 *   Inactive ──(wake word / explicit activate)──▶ Active
 *   Active   ──(every interaction: touch())──────▶ Active (timer reset)
 *   Active   ──(no interaction for timeoutMs)────▶ Expired ─▶ Inactive
 *   Active   ──(stop())──────────────────────────▶ Inactive
 *
 * The manager is deliberately dumb: it tracks `isActive` and a timer, and
 * reports transitions through an optional `onExpire` callback. The
 * ConversationManager decides what a transition *means* (return to Idle,
 * re-arm the wake word detector, drop working memory, …). Keeping the
 * policy in the manager keeps this unit pure and testable.
 *
 * The timeout is configurable (default 8 minutes) and never hardcoded —
 * see `ConversationConfig.sessionTimeoutMs`.
 */

/** Inactivity timeout used when the config doesn't specify one. */
export const DEFAULT_SESSION_TIMEOUT_MS = 8 * 60_000;

export interface ConversationSessionManagerDeps {
  /** Inactivity timeout in ms. Must be > 0. */
  timeoutMs?: number;
  /** Fired when the inactivity timer expires and the session ends. */
  onExpire?: () => void;
}

export class ConversationSessionManager {
  private readonly timeoutMs: number;
  private readonly onExpire: (() => void) | null;
  private active = false;
  private timer: ReturnType<typeof setTimeout> | null = null;

  constructor(deps: ConversationSessionManagerDeps = {}) {
    this.timeoutMs = deps.timeoutMs ?? DEFAULT_SESSION_TIMEOUT_MS;
    this.onExpire = deps.onExpire ?? null;
    if (this.timeoutMs <= 0) {
      throw new Error("ConversationSessionManager: timeoutMs must be > 0");
    }
  }

  /** Whether a conversation session is currently active. */
  get isActive(): boolean {
    return this.active;
  }

  /** Start (or keep) an active session and arm the inactivity timer.
   *  Called on the first wake word and on every subsequent interaction. */
  touch(): void {
    this.active = true;
    this.disarm();
    this.timer = setTimeout(() => {
      this.timer = null;
      this.expire();
    }, this.timeoutMs);
  }

  /** End the session immediately. Used on stop()/dispose. */
  deactivate(): void {
    this.active = false;
    this.disarm();
  }

  /** Force expiry now (mainly for tests / manual triggers). */
  expire(): void {
    if (!this.active) return;
    this.active = false;
    this.disarm();
    this.onExpire?.();
  }

  /** Stop the inactivity timer without ending the session. */
  private disarm(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }
}
