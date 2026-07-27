/**
 * Subsystem Protocols the ConversationManager depends on.
 *
 * Per the Phase 5 spec: "Depend on interfaces. Never depend
 * directly on implementation classes." The Manager never
 * imports WhisperKit, Kokoro, AgentBackend, or WebAudio. It
 * only knows these shapes.
 *
 * Each interface is intentionally minimal — the smallest
 * surface that lets the manager drive the subsystem. Adding
 * a new method is a deliberate decision that ripples to the
 * manager and every test stub.
 *
 * Implementations live elsewhere:
 *   - IWakeWord          apps/brain/.../wake/  (Python today, future Core ML)
 *   - ISpeechRecognizer  apps/audio-bridge + apps/brain/voice (WhisperKit)
 *   - ILLM               apps/brain/.../brain/  (AgentBackend Protocol)
 *   - ITTS               apps/brain/.../tts/    (Kokoro today)
 *   - IAudioPlayer       apps/shell renderer (WebAudio)
 *   - IConversationAnimation  AnimationController adapter
 *
 * The shell-side ConversationManager imports these from
 * "./interfaces" and is given concrete adapters at
 * construction time. The actual adapters are wired in
 * later chunks (Phase 5.2+).
 */

import type { ConversationEvent, PartialTranscript, ClaudeCodeToken, TtsSentence, TtsAudioChunk, SpokenToken } from "./types";

/** Subscribed event payload. */
export type ConversationEventListener = (event: ConversationEvent) => void;
export type Unsubscribe = () => void;

export type { ConversationEvent, ClaudeCodeToken, SpokenToken } from "./types";

/** Wake word detector. Always-on when the manager is
 *  Idle. Emits events through the wake word slot of the
 *  ConversationManager event bus. */
export interface IWakeWord {
  /** Start listening for the wake phrase. Idempotent. */
  start(): Promise<void>;
  /** Stop. Idempotent. */
  stop(): Promise<void>;
  /** Update the wake phrase at runtime. */
  setPhrase(phrase: string): void;
  /** Current phrase. */
  readonly phrase: string;
}

/** Streaming speech recognizer. The manager starts it when
 *  entering Listening, stops it on Interrupted / Idle. The
 *  recognizer emits partial transcripts through the
 *  ConversationManager's event bus. */
export interface ISpeechRecognizer {
  start(generation: number): Promise<void>;
  stop(): Promise<void>;
  /** Update the language at runtime. */
  setLanguage?(lang: string): void;
}

/** Claude Code runtime — the project's permanent
 *  reasoning engine. The shell's view of the brain's
 *  Claude Code instance.
 *
 *  Phase 5.3: replaces the old generic `ILLM` interface.
 *  We do NOT build a generic LLM abstraction. Claude Code
 *  is the brain; every intelligent capability the
 *  companion will ever exhibit flows through it. The
 *  token stream carries Claude Code's raw output (with
 *  [SPEAK]…[/SPEAK] tags); the dialogue layer is
 *  responsible for extracting the spoken text. */
export interface IClaudeCode {
  /** Open a streaming turn. Claude Code is given the user
   *  utterance + any context. Returns a handle the
   *  manager can use to cancel. */
  startTurn(opts: {
    utterance: string;
    generation: number;
    /** Per-turn personality hints; Claude Code may
     *  modulate tone. */
    personalityHints?: string[];
  }): Promise<IClaudeCodeTurnHandle>;
}

export interface IClaudeCodeTurnHandle {
  /** Token stream consumer. Claude Code pushes raw
   *  tokens; the manager routes them through the
   *  dialogue layer. */
  onToken(handler: (token: ClaudeCodeToken) => void): void;
  /** Spoken-text stream consumer. The dialogue layer
   *  emits only the spoken portion; the manager forwards
   *  these to the speech bubble + TTS. */
  onSpeak(handler: (token: SpokenToken) => void): void;
  /** End-of-stream notification. Fires once. */
  onEnd(handler: () => void): void;
  /** Error notification. Fires once. */
  onError(handler: (msg: string) => void): void;
  /** Cancel the stream. Claude Code stops emitting and
   *  resolves any pending promises. Idempotent. */
  cancel(): void;
  /** Awaitable: resolves when Claude Code has fully
   *  ended (clean end, error, or cancel). */
  whenDone(): Promise<void>;
}

/** Dialogue layer — transforms Claude Code's raw output
 *  into natural conversational speech. The default
 *  implementation extracts [SPEAK]…[/SPEAK] blocks; a
 *  future implementation may use a small fast model to
 *  rewrite the response in real time.
 *
 *  The dialogue layer is a streaming state machine: it
 *  may receive tokens that split a [SPEAK] tag across
 *  boundaries. processToken() is called for every
 *  Claude Code token and returns the spoken text
 *  (if any) that became available with that token.
 *  flush() is called at the end of a turn to extract
 *  any final spoken text from the buffered state.
 *  reset() clears the buffered state for a new turn. */
export interface IDialogueLayer {
  /** Process a Claude Code token. Returns the spoken
   *  text that became available with this token, or
   *  an empty string if no new spoken text was
   *  extracted. */
  processToken(token: ClaudeCodeToken): string;
  /** Flush any pending state. Called at the end of a
   *  turn to extract any final spoken text from the
   *  buffer (including a fallback for raw text with
   *  no [SPEAK] tags). */
  flush(): string;
  /** Reset for a new turn. */
  reset(): void;
}

/** Streaming TTS. The manager hands sentence chunks to the
 *  TTS as the LLM produces them. The TTS pushes audio
 *  chunks through the bus; the renderer-side IAudioPlayer
 *  plays them. */
export interface ITTS {
  /** Open a streaming synthesis session. The TTS
   *  streams audio chunks back as it produces them. */
  startSession(opts: {
    voice: string;
    speed: number;
    sampleRateHz: number;
    generation: number;
  }): Promise<ITTSHandle>;
}

export interface ITTSHandle {
  /** Hand a sentence to the TTS. The TTS may begin
   *  emitting audio before the sentence is fully
   *  synthesised. */
  enqueue(sentence: TtsSentence): void;
  /** Cancel the session. Drops any in-flight synthesis
   *  and any queued sentences. Idempotent. */
  cancel(): void;
  /** Awaitable: resolves when the session has drained
   *  or been cancelled. */
  whenDone(): Promise<void>;
  /** Audio chunk consumer. The TTS pushes PCM chunks
   *  as it produces them. */
  onAudio(handler: (chunk: TtsAudioChunk) => void): void;
  /** Session-end notification. Fires once. */
  onEnd(handler: () => void): void;
  /** Error notification. Fires once. */
  onError(handler: (msg: string) => void): void;
}

/** Audio player — renderer side (WebAudio). The manager
 *  hands it audio chunks; the player buffers + plays +
 *  handles interruption. */
export interface IAudioPlayer {
  /** Start a playback session. Any in-flight session is
   *  stopped and its queue cleared. */
  startSession(): void;
  /** Hand the player a chunk of PCM. */
  enqueue(chunk: TtsAudioChunk): void;
  /** Stop + clear the queue. Idempotent. */
  interrupt(): void;
  /** Awaitable: resolves when the queue is empty AND
   *  playback has finished. */
  whenDrained(): Promise<void>;
  /** Mute / unmute without interrupting. */
  setMuted(muted: boolean): void;
}

/** Animation adapter. The manager never touches bones; it
 *  asks the adapter for state changes. The adapter is a
 *  thin wrapper over the existing AnimationController. */
export interface IConversationAnimation {
  /** Push a renderer-level state. The adapter maps
   *  ConversationState → CompanionState via the helper
   *  in types.ts. */
  setRendererState(state: import("./types").MappedRendererState): void;
  /** Hint the next idle state (e.g. "listening", "talking_relaxed"). */
  hintIdleState(name: string): void;
  /** Hint that the mouth should be moving (used during
   *  Speaking even before the first audio chunk arrives). */
  setMouthActivity(active: boolean): void;
}

/** Speech bubble adapter. The manager pushes partial
 *  transcripts (during Listening) and streaming responses
 *  (during Speaking) to the adapter. */
export interface IConversationBubble {
  showPartial(text: string): void;
  showStreaming(text: string): void;
  /** Mark the current text final and stop updating. */
  freeze(): void;
  hide(): void;
}

/** Optional event log. The manager logs every state change
 *  + every event at info level. Subscribers can attach a
 *  custom sink to forward to a metrics pipeline. */
export interface IConversationTelemetry {
  recordEvent(event: ConversationEvent): void;
  recordError(message: string, recoverable: boolean): void;
}

/** No-op default telemetry — keeps the manager testable
 *  without a real logger. */
export class NullTelemetry implements IConversationTelemetry {
  recordEvent(_event: ConversationEvent): void { /* no-op */ }
  recordError(_message: string, _recoverable: boolean): void { /* no-op */ }
}

/** Partial transcript consumer — a higher-level view of
 *  the STT pipeline. The manager doesn't need to know
 *  whether transcripts come from WhisperKit partials or
 *  from a future faster-whisper backend. */
export interface ITranscriptSink {
  pushPartial(transcript: PartialTranscript): void;
  pushFinal(transcript: PartialTranscript): void;
  reset(): void;
}
