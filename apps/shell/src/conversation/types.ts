/**
 * Conversation subsystem — shared types.
 *
 * Phase 5.1 — the ConversationManager + state machine. The voice
 * pipeline (wake word, STT, LLM, TTS, audio playback) is not wired
 * yet; this chunk ships the orchestrator skeleton + a debug
 * overlay so the state machine, the animation hints, the glow
 * mapping, and the speech bubble can be exercised end-to-end.
 *
 * Module map:
 *   types.ts                 this file
 *   ConversationStateMachine.ts   deterministic FSM over ConversationState
 *   interfaces/              subsystem Protocols (IWakeWord, ISpeechRecognizer,
 *                             ILLM, ITTS, IAudioPlayer, IConversationAnimation)
 *   ConversationManager.ts   the central orchestrator
 *   debug/DebugOverlay.tsx   manual state trigger UI (dev-only)
 *
 * The ConversationManager never knows which implementation is
 * behind each interface. The WakeWordMatcher, WhisperKit STT,
 * AgentBackend, Kokoro TTS, and the renderer-side AudioPlayer
 * each live behind their own Protocol — a swap is a single
 * constructor argument.
 */

import type { CompanionState } from "../companion/types";

/** Full conversation state set, per the Phase 5 spec.
 *
 *  Required:  Idle, WakeDetected, Listening, Thinking, Speaking,
 *             Interrupted.
 *  Additional: Muted, Sleeping, Error, Disconnected.
 *  Future:    ScreenUnderstanding, ToolExecution, Planning,
 *             Coding. Reserved in the type but not implemented. */
export type ConversationState =
  | "Idle"
  | "WakeDetected"
  | "Listening"
  | "Thinking"
  | "Speaking"
  | "Interrupted"
  | "Muted"
  | "Sleeping"
  | "Error"
  | "Disconnected"
  // Future states (designed but not implemented):
  | "ScreenUnderstanding"
  | "ToolExecution"
  | "Planning"
  | "Coding";

/** Reasons an interrupt can be triggered. */
export type InterruptReason =
  | "user_speech" // VAD / STT detected user speaking
  | "wake_reset" // wake word re-fired
  | "manual" // user-initiated key / button
  | "llm_done" // LLM stream ended naturally
  | "tts_error" // TTS error
  | "timeout"; // safety timeout (e.g. speaking too long)

/** Reasons a turn ends (returns to Idle). */
export type TurnEndReason =
  | "llm_completed"
  | "llm_error"
  | "tts_completed"
  | "tts_error"
  | "cancelled"
  | "user_ended";

/** A snapshot of the partial transcript while the user is
 *  still speaking. The ConversationManager forwards these
 *  to the speech bubble and to any UI subscriber. The
 *  `generation` field is the turn generation when the
 *  transcript was produced; stale events are dropped. */
export interface PartialTranscript {
  text: string;
  utteranceId: string;
  isFinal: boolean;
  receivedAt: number; // performance.now()
  generation?: number;
}

/** A streaming LLM token (or token chunk). The ConversationManager
 *  segments these into sentence chunks and forwards to TTS.
 *
 *  Phase 5.3: this is now specifically a *Claude Code* token.
 *  We do not build a generic LLM abstraction. Claude Code is
 *  the project's reasoning engine. The token's `raw` field
 *  may include [SPEAK]…[/SPEAK] tags from Claude Code's
 *  dialogue-layer system prompt; the dialogue layer extracts
 *  the spoken text.
 */
export interface ClaudeCodeToken {
  /** Raw text from Claude Code. May include [SPEAK]
   *  blocks; the dialogue layer is responsible for
   *  filtering. */
  raw: string;
  /** Accumulated raw text across all tokens in this turn. */
  rawAccumulated: string;
  /** Index of this token within the turn. */
  index: number;
}

/** A streaming spoken-text token emitted by the dialogue
 *  layer. The shell routes these to TTS. */
export interface SpokenToken {
  text: string;
  spokenAccumulated: string;
  index: number;
}

/** A turn sent to Claude Code. The shell publishes this
 *  on the `assistant://user_turn` IPC channel; the brain's
 *  `BrainOrchestrator.run_turn()` consumes it.
 *
 *  The shell-side `UserTurn` is a thin shape that mirrors
 *  the brain's `UserTurn` (apps/brain/.../brain/types.py).
 *  The two sides stay in sync because both are owned by
 *  the project. A schema change on one side is a
 *  coordinated change on the other. */
export interface UserTurn {
  /** The user utterance. Required. */
  text: string;
  /** Optional: target a specific Claude Code session.
   *  When omitted, the brain uses its current session. */
  sessionId?: string;
  /** Per-turn personality hints. Forwarded to Claude
   *  Code's system prompt prefix for this turn only. */
  personalityHints?: string[];
  /** Optional: path or URL of an image attached to
   *  this turn. Reserved for future screen-understanding
   *  / OCR-driven turns. */
  images?: string[];
  /** Optional: path to an audio attachment (e.g. a
   *  voice replay after interrupt). Reserved. */
  audioPath?: string;
  /** Optional: per-turn generation id, used by the
   *  shell to drop stale turns. The brain echoes it
   *  back on every event so the shell can route only
   *  events for the current generation. */
  generation?: number;
}

/** A sentence chunk handed to TTS. Multiple of these fire per
 *  turn as the LLM streams. */
export interface TtsSentence {
  text: string;
  index: number;
  startedAt: number;
}

/** Audio chunk arriving from TTS. PCM float32 mono at the
 *  TTS service's native sample rate. */
export interface TtsAudioChunk {
  samples: Float32Array;
  sampleRateHz: number;
  sentenceIndex: number;
  /** Phase 5.5: one ARKit viseme index per ~20 ms of audio within
   *  this chunk, computed by the brain's TTS service from Kokoro's
   *  phoneme stream. Drives real, phoneme-synced lip sync. Empty when
   *  the TTS backend doesn't expose phonemes (stub fallback). */
  visemes?: number[];
}

/** All events the ConversationManager emits on its event bus.
 *  Subscribers (UI, speech bubble, audio player) react to
 *  these. The Manager itself never polls. */
export type ConversationEvent =
  | {
      type: "state_changed";
      from: ConversationState;
      to: ConversationState;
      at: number;
    }
  | { type: "wake_detected"; word: string; confidence: number; at: number }
  | { type: "transcript_partial"; transcript: PartialTranscript }
  | { type: "transcript_final"; transcript: PartialTranscript }
  | { type: "claude_code_token"; token: ClaudeCodeToken }
  | { type: "claude_code_spoken"; spoken: SpokenToken }
  | { type: "claude_code_first_token"; at: number }
  | { type: "claude_code_completed"; at: number }
  | { type: "claude_code_error"; message: string; at: number }
  | { type: "tts_requested"; sentence: TtsSentence }
  | { type: "tts_audio"; chunk: TtsAudioChunk }
  | { type: "tts_started"; at: number }
  | { type: "tts_ended"; reason: TurnEndReason; at: number }
  | { type: "interrupted"; reason: InterruptReason; at: number }
  | { type: "turn_ended"; reason: TurnEndReason; at: number }
  | { type: "session_expired"; at: number }
  | { type: "error"; message: string; recoverable: boolean; at: number };

/** Public configuration block for the ConversationManager. Sits
 *  in the companion manifest under `conversation`. Every field
 *  is optional; the ConversationManager has sensible defaults. */
export interface ConversationConfig {
  /** Wake phrase the wake word detector listens for. */
  wakePhrase?: string;
  /** Silence timeout — milliseconds of silence before
   *  Listening → Thinking. Must exceed the bridge's STT
   *  partial cadence (~1 s) plus the transcribe + final
   *  delivery gap, or the manager opens a turn with a
   *  partial transcript mid-utterance. Default 2000 ms. */
  silenceTimeoutMs?: number;
  /** Thinking state cap — milliseconds before Thinking →
   *  Speaking/Idle even if the LLM hasn't streamed a token.
   *  The brain streams TTS only after LLM first token +
   *  Kokoro synthesis (cold start can be ~9 s), so this
   *  must be generous. Default 20000 ms. */
  thinkingCapMs?: number;
  /** Maximum characters in the speech bubble. The bubble
   *  truncates beyond this. Default 96. */
  bubbleMaxChars?: number;
  /** Soft timeout on a single TTS utterance. If the TTS
   *  takes longer than this, the ConversationManager
   *  interrupts and returns to Idle. Default 30 s. */
  ttsTimeoutMs?: number;
  /** Self-speech suppression window — milliseconds AFTER the assistant
   *  finishes speaking during which VAD auto-wake and STT transcripts are
   *  ignored. The mic hears the assistant's own TTS output (no echo
   *  cancellation in passive capture, ADR-028); without this window the
   *  assistant transcribes its own words and re-responds to them forever
   *  (the "friend" echo loop). Default 3000 ms. */
  selfSpeechSuppressionMs?: number;
  /** Soft personality hint passed to the LLM and to the
   *  AnimationController's state-hint layer. Future work
   *  will turn this into per-state expression bias. */
  personalityHints?: string[];
  /** Continuous-conversation session timeout — milliseconds of user
   *  inactivity before the active conversation session expires and the
   *  wake phrase is required again. While a session is active the user
   *  speaks naturally without re-waking. Default 8 minutes. */
  sessionTimeoutMs?: number;
  /** Enable the debug overlay in the renderer. Default false
   *  in production. The dev scripts set it true. */
  debugOverlay?: boolean;
}

export const DEFAULT_CONVERSATION_CONFIG: Required<ConversationConfig> = {
  wakePhrase: "hey assistant",
  silenceTimeoutMs: 2000,
  thinkingCapMs: 20000,
  bubbleMaxChars: 96,
  ttsTimeoutMs: 30_000,
  selfSpeechSuppressionMs: 3000,
  personalityHints: ["calm", "warm"],
  sessionTimeoutMs: 8 * 60_000,
  debugOverlay: false,
};

/** The 5 renderer-visible states. The ConversationManager
 *  maps its 9-state internal model down to this. The mapping
 *  is intentionally lossy — the renderer doesn't need to know
 *  "Interrupted" vs "Listening" vs "Muted", only the visual
 *  cue for the moment. */
export type MappedRendererState = CompanionState;

/** Map a conversation state to the renderer's state. The
 *  mapping is intentionally conservative: the renderer never
 *  sees "WakeDetected" or "Interrupted" (both are transient). */
export function mapToRendererState(s: ConversationState): MappedRendererState {
  switch (s) {
    case "Idle":
    case "WakeDetected":
    case "Muted":
    case "Sleeping":
    case "Disconnected":
    case "ScreenUnderstanding":
    case "ToolExecution":
    case "Planning":
    case "Coding":
      return "idle";
    case "Listening":
    case "Interrupted":
      return "listening";
    case "Thinking":
      return "thinking";
    case "Speaking":
      return "speaking";
    case "Error":
      return "error";
  }
}

/** Map a conversation state to the AnimationController's
 *  idle-state hint. Returns null if the conversation state
 *  has no idle hint (e.g. pure Idle / Error). The hint is
 *  a request — the state machine may pick a different clip
 *  from the same pool. */
export function mapToIdleStateHint(s: ConversationState): string | null {
  switch (s) {
    case "WakeDetected":
      return null; // tiny eye widen is procedural, not a state change
    case "Listening":
      return "listening";
    case "Thinking":
      return "thinking";
    case "Speaking":
      // Random between a few talking states. The state machine
      // itself picks the clip from the pool; we just hint which
      // pool to bias toward. Per-turn rotation lives in the
      // AnimationController.
      return "talking_relaxed";
    case "Interrupted":
      return "listening";
    case "Muted":
    case "Sleeping":
    case "Disconnected":
      return "relaxed";
    case "Error":
      return null;
    case "Idle":
    default:
      return null;
  }
}
