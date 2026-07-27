/**
 * BrainClaudeCode — shell-side IClaudeCode implementation backed by
 * the brain's Claude Code runtime over IPC.
 *
 * Phase 5.4 wires the conversation pipeline to a real, persistent
 * Claude Code session. The brain's `BrainOrchestrator` (Python)
 * owns the `claude-agent-sdk` `ClaudeSDKClient` and streams events
 * back to the shell over the Tauri IPC bus. This class:
 *
 * 1. Implements `IClaudeCode` so the `ConversationManager` can
 *    open turns the same way it opens any other backend.
 * 2. Sends a `user_turn` IPC event when `startTurn` is called.
 * 3. Receives the brain's response events (`speak_delta`,
 *    `claude_code_token`, `claude_code_error`, session
 *    lifecycle) on a dedicated IPC channel and routes them to
 *    the current turn handle.
 *
 * The brain's events carry the dialogue-layer-filtered spoken
 * text (`speak_delta`) and the raw Claude Code tokens
 * (`claude_code_token`). The shell routes them to the
 * `ConversationManager`'s existing `onSpokenToken` /
 * `onClaudeCodeToken` handlers (added in 5.3). The bubble shows
 * the spoken text; the diagnostic channel carries the raw
 * tokens.
 *
 * The class is intentionally minimal: the actual IPC subscription
 * is owned by the TauriVoiceAdapter (or whatever consumer the
 * app uses). The adapter calls this class's `on*` methods when
 * it sees the corresponding event types. This keeps the
 * `BrainClaudeCode` testable with a `FakeEventBus` (no Tauri
 * runtime required).
 */

import type { IEventBus, EventSubscription } from "./eventBus";
import type { IClaudeCode, IClaudeCodeTurnHandle } from "./interfaces";
import type { ClaudeCodeToken, SpokenToken, UserTurn } from "./types";

/** Shape of the IPC events the brain publishes. */
export type ClaudeCodeEvent =
  | { type: "claude_code_session_started"; sessionId: string }
  | { type: "claude_code_session_disconnected"; sessionId: string }
  | { type: "claude_code_session_resumed"; sessionId: string }
  | { type: "speak_delta"; text: string; sessionId?: string }
  | {
      type: "claude_code_token";
      raw: string;
      rawAccumulated: string;
      index: number;
    }
  | { type: "claude_code_end"; sessionId?: string }
  | {
      type: "claude_code_error";
      code: string;
      message: string;
      sessionId?: string;
    };

/** IPC channel the brain publishes Claude Code events on. */
export const CLAUDE_CODE_CHANNEL = "assistant://claude_code_event";

/** IPC channel the shell used to publish user turns on (legacy; Phase 5.5
 *  routes turns through the `brain_send_turn` Tauri command instead). */
export const USER_TURN_CHANNEL = "assistant://user_turn";

export interface BrainClaudeCodeDeps {
  bus: IEventBus;
  /** Send a user turn to the brain's reasoning runtime.
   *  Phase 5.5: routed via the `brain_send_turn` Tauri command. */
  sendTurn?: (turn: UserTurn) => Promise<void>;
  /** Cancel the in-flight turn (barge-in). Phase 5.5: routed via the
   *  `brain_cancel_turn` Tauri command. */
  cancelTurn?: () => Promise<void>;
}

/**
 * `IClaudeCode` implementation backed by the brain's Claude Code
 * runtime. Subscribes to `assistant://claude_code_event` for
 * streamed events; sends `user_turn` to start a turn.
 */
export class BrainClaudeCode implements IClaudeCode {
  private readonly bus: IEventBus;
  private readonly sendTurnFn: ((turn: UserTurn) => Promise<void>) | null;
  private readonly cancelTurnFn: (() => Promise<void>) | null;
  private subscription: EventSubscription | null = null;
  private currentHandle: _HandleInternal | null = null;
  private sessionId: string | null = null;
  /** Per-turn counter for incoming `claude_code_token` events.
   *  Mirrors the brain's per-turn index. Used so the renderer
   *  can display the raw token stream in order. */
  private tokenIndex = 0;

  constructor(deps: BrainClaudeCodeDeps) {
    this.bus = deps.bus;
    this.sendTurnFn = deps.sendTurn ?? null;
    this.cancelTurnFn = deps.cancelTurn ?? null;
  }

  /** Start listening for Claude Code events on the bus.
   *  Idempotent. Called by the TauriVoiceAdapter. */
  start(): void {
    if (this.subscription) return;
    const sub = this.bus.subscribe(CLAUDE_CODE_CHANNEL);
    this.subscription = sub;
    (
      sub as EventSubscription & { _attach?: (h: (p: unknown) => void) => void }
    )._attach?.((payload) => this.onBusPayload(payload));
  }

  /** Stop listening. Idempotent. */
  stop(): void {
    this.subscription?.unlisten();
    this.subscription = null;
  }

  /** Test-only: directly push an event into the adapter.
   *  Production wiring goes through `start()` + the IPC bus. */
  __test__ingest(event: ClaudeCodeEvent): void {
    this.ingest(event);
  }

  // ---- IClaudeCode ------------------------------------------------

  async startTurn(opts: {
    utterance: string;
    generation: number;
    personalityHints?: string[];
  }): Promise<IClaudeCodeTurnHandle> {
    // Send the user turn to the brain. The brain drives the reasoning
    // runtime and streams events back on the claude_code_event channel.
    const userTurn: UserTurn = {
      text: opts.utterance,
      sessionId: this.sessionId ?? undefined,
      generation: opts.generation,
      personalityHints: opts.personalityHints,
    };
    if (this.sendTurnFn) {
      try {
        await this.sendTurnFn(userTurn);
      } catch (err) {
        // The turn wasn't delivered. The handle still exists so the
        // manager's error path can surface it.
        console.warn("[claudecode] sendTurn failed:", err);
      }
    } else {
      console.warn(
        "[claudecode] no sendTurn transport wired — user turn NOT sent to the brain",
      );
    }

    // Build the turn handle. The current handle is stored
    // so `ingest` can route events to it. cancel() fires the
    // brain's barge-in path (the shell's ConversationManager
    // already stops its own TTS + audio).
    const handle = new _HandleInternal(() => {
      if (this.cancelTurnFn) {
        void this.cancelTurnFn().catch((err) => {
          console.warn("[claudecode] cancelTurn failed:", err);
        });
      }
    });
    this.currentHandle = handle;
    this.tokenIndex = 0;
    return handle.asPublic();
  }

  // ---- Event routing ----------------------------------------------

  /** Adapter between the Tauri bus payload and the typed
   *  `ClaudeCodeEvent`. The Tauri-side IPC layer (see
   *  apps/shell/src-tauri/src/ipc.rs) wraps the brain's
   *  `Hello{world: "type|key=value|..."}` carriers in a
   *  `{event_type, world, ts_ms}` shape. We re-parse the
   *  `world` back into the typed `ClaudeCodeEvent` the
   *  rest of this class expects. The parser is a thin
   *  inverse of the brain's `_shell()` method (see
   *  apps/brain/src/assistant/brain/orchestrator.py).
   *  Drops unknown / malformed events silently — the
   *  bus is fire-and-forget; we'd rather log and move
   *  on than crash the renderer. */
  private onBusPayload(payload: unknown): void {
    if (!payload || typeof payload !== "object") return;
    const obj = payload as {
      event_type?: string;
      world?: string;
      ts_ms?: number;
    };
    if (typeof obj.world !== "string") return;
    const parsed = parseWorldToEvent(obj.world);
    if (!parsed) {
      // Unknown event type. Log once and drop.
      console.warn(
        `[claudecode] unknown event type in world: ${obj.world.slice(0, 80)}`,
      );
      return;
    }
    this.ingest(parsed);
  }

  private ingest(event: ClaudeCodeEvent): void {
    switch (event.type) {
      case "claude_code_session_started":
      case "claude_code_session_disconnected":
      case "claude_code_session_resumed":
        if (event.sessionId) this.sessionId = event.sessionId;
        return;
      case "speak_delta": {
        if (!this.currentHandle) return;
        const text = event.text;
        if (!text) return;
        const spoken: SpokenToken = {
          text,
          spokenAccumulated: this.currentHandle.spokenAccumulated + text,
          index: this.currentHandle.nextIndex(),
        };
        this.currentHandle.spokenAccumulated = spoken.spokenAccumulated;
        this.currentHandle.emitSpeak(spoken);
        return;
      }
      case "claude_code_token": {
        if (!this.currentHandle) return;
        const token: ClaudeCodeToken = {
          raw: event.raw,
          rawAccumulated: event.rawAccumulated,
          index: event.index >= 0 ? event.index : this.tokenIndex,
        };
        this.tokenIndex += 1;
        this.currentHandle.emitToken(token);
        return;
      }
      case "claude_code_end": {
        if (!this.currentHandle) return;
        this.currentHandle.end();
        this.currentHandle = null;
        return;
      }
      case "claude_code_error": {
        if (!this.currentHandle) return;
        this.currentHandle.error(event.message);
        this.currentHandle = null;
        return;
      }
    }
  }
}

/** Internal turn handle. Tracks the per-turn state. */
class _HandleInternal {
  readonly handle: IClaudeCodeTurnHandle;
  spokenAccumulated = "";
  private tokenHandlers: Array<(t: ClaudeCodeToken) => void> = [];
  private speakHandlers: Array<(t: SpokenToken) => void> = [];
  private endHandlers: Array<() => void> = [];
  private errorHandlers: Array<(m: string) => void> = [];
  private cancelledCount = 0;
  private doneResolvers: Array<() => void> = [];
  private donePromise: Promise<void>;
  private index = 0;

  constructor(private readonly onCancel?: () => void) {
    this.donePromise = new Promise<void>((resolve) => {
      this.doneResolvers.push(resolve);
    });
    const handle: IClaudeCodeTurnHandle = {
      onToken: (h) => this.tokenHandlers.push(h),
      onSpeak: (h) => this.speakHandlers.push(h),
      onEnd: (h) => this.endHandlers.push(h),
      onError: (h) => this.errorHandlers.push(h),
      cancel: () => {
        this.cancelledCount += 1;
        this.onCancel?.();
      },
      whenDone: () => this.donePromise,
    };
    this.handle = handle;
  }

  nextIndex(): number {
    return this.index++;
  }

  emitToken(token: ClaudeCodeToken): void {
    for (const h of this.tokenHandlers) h(token);
  }

  emitSpeak(token: SpokenToken): void {
    for (const h of this.speakHandlers) h(token);
  }

  end(): void {
    for (const h of this.endHandlers) h();
    for (const r of this.doneResolvers) r();
  }

  error(message: string): void {
    for (const h of this.errorHandlers) h(message);
    for (const r of this.doneResolvers) r();
  }

  asPublic(): IClaudeCodeTurnHandle {
    return this.handle;
  }
}

// ---- World-field parser --------------------------------------------

/** Parse a `Hello.world` carrier into a typed `ClaudeCodeEvent`.
 *  The brain encodes each event as `type|key=value|key2=value2|...`
 *  (see `BrainOrchestrator._shell` in
 *   apps/brain/src/assistant/brain/orchestrator.py). The Tauri
 *  side forwards the world string verbatim; the renderer
 *  re-parses it.
 *
 *  Returns null for unknown types. The brain may add new event
 *  types in the future; the renderer will see them as warnings
 *  rather than crashes. */
function parseWorldToEvent(world: string): ClaudeCodeEvent | null {
  const parts = world.split("|");
  const type = parts[0];
  if (!type) return null;
  const fields = new Map<string, string>();
  for (let i = 1; i < parts.length; i += 1) {
    const eq = parts[i]!.indexOf("=");
    if (eq < 0) continue;
    const key = parts[i]!.slice(0, eq);
    const value = parts[i]!.slice(eq + 1);
    fields.set(key, value);
  }
  switch (type) {
    case "speak_delta": {
      const text = fields.get("text") ?? "";
      return {
        type: "speak_delta",
        text,
        sessionId: fields.get("session") ?? undefined,
      };
    }
    case "claude_code_token": {
      const raw = fields.get("raw") ?? "";
      const rawAccumulated = fields.get("raw_accumulated") ?? raw;
      const indexStr = fields.get("index") ?? "0";
      const index = parseInt(indexStr, 10) || 0;
      return { type: "claude_code_token", raw, rawAccumulated, index };
    }
    case "claude_code_end":
      return {
        type: "claude_code_end",
        sessionId: fields.get("session") ?? undefined,
      };
    case "claude_code_error": {
      const code = fields.get("code") ?? "unknown";
      const message = fields.get("message") ?? fields.get("text") ?? code;
      return {
        type: "claude_code_error",
        code,
        message,
        sessionId: fields.get("session") ?? undefined,
      };
    }
    case "claude_code_session_started":
    case "claude_code_session_disconnected":
    case "claude_code_session_resumed":
      return {
        type,
        sessionId: fields.get("session") ?? fields.get("session_id") ?? "",
      };
    case "turn_started":
    case "turn_completed":
    case "tool_use":
    case "permission_request":
    case "tts_request":
    case "tts_end":
    case "thinking_delta":
      // These are present in the wire but not consumed by
      // the IClaudeCode interface. We surface them as
      // session-lifecycle events so a future diagnostic
      // overlay can render them without a separate
      // subscription.
      return {
        type: "claude_code_session_started",
        sessionId: fields.get("session") ?? "",
      };
    default:
      return null;
  }
}
