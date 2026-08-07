/**
 * ConversationManager — central orchestrator for the conversation
 * loop. Phase 5.1.
 *
 * Responsibilities (per the spec):
 *   - Owns the conversation state machine
 *   - Drives state transitions based on subsystem events
 *   - Coordinates the avatar / bubble / animation side
 *     through adapters (no bone / DOM access here)
 *   - Issues cancellation tokens when the user interrupts
 *   - Exposes an event bus for UI + future memory hook
 *
 * The manager never implements any subsystem itself. It only
 * orchestrates. Wake word, STT, LLM, TTS, audio playback each
 * live behind their own interface and are given to the manager
 * at construction time.
 *
 * Phase 5.1 ships with:
 *   - The state machine
 *   - The interfaces
 *   - The event bus
 *   - The state → renderer mapping
 *   - The bubble integration
 *   - The animation integration
 *   - A debug "trigger" API for manual state testing
 *
 * Phase 5.1 deliberately does NOT ship with:
 *   - A real wake word implementation
 *   - A real STT implementation
 *   - A real LLM implementation
 *   - A real TTS implementation
 *   - A real audio playback implementation
 *   - The IPC bridge from the audio sidecar into the manager
 *
 * Each of those arrives in 5.2 / 5.3 as separate chunks with
 * its own test pass.
 */

import {
  type ConversationConfig,
  type ConversationEvent,
  type ConversationState,
  DEFAULT_CONVERSATION_CONFIG,
  mapToIdleStateHint,
  mapToRendererState,
  type TurnEndReason,
  type InterruptReason,
  type ClaudeCodeToken,
  type SpokenToken,
  type TtsSentence,
  type TtsAudioChunk,
  type PartialTranscript,
} from "./types";
import {
  ConversationStateMachine,
  type TransitionTrigger,
} from "./ConversationStateMachine";
import {
  type IConversationAnimation,
  type IConversationBubble,
  type IConversationTelemetry,
  type ConversationEventListener,
  type Unsubscribe,
  type IWakeWord,
  type ISpeechRecognizer,
  type IClaudeCode,
  type IDialogueLayer,
  type ITTS,
  type IAudioPlayer,
  NullTelemetry,
} from "./interfaces";
import { DialogueLayer } from "./dialogueLayer";
import { ConversationSessionManager } from "./sessionManager";

/** Required dependencies. The animation + bubble adapters are
 *  required because the spec's primary objective is the visible
 *  state. The voice subsystems are optional in 5.1; the manager
 *  logs a warning and behaves as a state-only skeleton if any
 *  of them are missing. */
export interface ConversationManagerDeps {
  config: ConversationConfig;
  animation: IConversationAnimation;
  bubble: IConversationBubble;
  telemetry?: IConversationTelemetry;
  // Voice subsystems — all optional in 5.1.
  wakeWord?: IWakeWord;
  speechRecognizer?: ISpeechRecognizer;
  claudeCode?: IClaudeCode;
  tts?: ITTS;
  audioPlayer?: IAudioPlayer;
  /** Optional dialogue layer. If omitted, the manager
   *  instantiates a default [SPEAK]-extractor. */
  dialogueLayer?: IDialogueLayer;
}

export class ConversationManager {
  private readonly fsm: ConversationStateMachine;
  private readonly config: Required<ConversationConfig>;
  private readonly session: ConversationSessionManager;
  private readonly animation: IConversationAnimation;
  private readonly bubble: IConversationBubble;
  private readonly telemetry: IConversationTelemetry;
  private readonly wakeWord: IWakeWord | null;
  private readonly speechRecognizer: ISpeechRecognizer | null;
  // claudeCode is mutable because in Phase 5.4 the
  // BrainClaudeCode adapter is wired over IPC and the
  // TauriEventBus subscription is asynchronous. The
  // manager may be constructed before the IPC bus
  // resolves; setClaudeCode() is called once the
  // adapter is ready. setClaudeCode() is idempotent;
  // subsequent calls replace the previous binding.
  private claudeCode: IClaudeCode | null;
  /** Dialogue layer — always non-null. The constructor
   *  instantiates a default if the caller does not
   *  supply one. The dialogue layer is a mandatory
   *  transform between Claude Code and TTS. */
  private readonly dialogueLayer: IDialogueLayer;
  private readonly tts: ITTS | null;
  private readonly audioPlayer: IAudioPlayer | null;

  private readonly listeners = new Set<ConversationEventListener>();
  private offFsm: () => void;

  // Per-turn state.
  private currentUtterance = "";
  private currentGeneration = 0;
  /** Accumulated raw text from Claude Code (including
   *  [SPEAK] tags). Not spoken — kept for diagnostics. */
  private claudeCodeAccumulated = "";
  /** Spoken text (post-dialogue-layer), shown in the bubble. */
  private spokenAccumulated = "";
  /** Sentence-segmenter buffer. The dialogue-layer's
   *  spoken output is fed here; complete sentences are
   *  enqueued to TTS. */
  private sentenceBuffer = "";
  private ttsSentenceIndex = 0;
  private thinkingTimer: ReturnType<typeof setTimeout> | null = null;
  private silenceTimer: ReturnType<typeof setTimeout> | null = null;
  private ttsTimer: ReturnType<typeof setTimeout> | null = null;
  /** True while the assistant's TTS is playing. The mic hears this audio
   *  (passive capture has no echo cancellation, ADR-028), so VAD/STT
   *  events during our own speech are the echo, not the user. */
  private inSelfSpeech = false;
  /** `performance.now()` deadline (relative to the FSM clock) after the
   *  assistant stops speaking during which VAD auto-wake + STT transcripts
   *  are still suppressed. Covers the bridge's STT latency: the echo of our
   *  last sentence is transcribed ~1-3 s after we stop talking, and without
   *  this window it loops back as a new turn forever. */
  private selfSpeechSuppressUntil = 0;
  private currentTtsHandle: import("./interfaces").ITTSHandle | null = null;
  private currentClaudeCodeHandle:
    import("./interfaces").IClaudeCodeTurnHandle | null = null;
  /** Sentences that arrived before the TTS session was
   *  open. We queue them and drain after the session's
   *  startSession promise resolves. Without this, two
   *  sentences emitted in the same LLM token tick would
   *  each open a fresh TTS session because the first
   *  session's startSession promise hadn't resolved yet. */
  private pendingTtsSentences: TtsSentence[] = [];
  private ttsSessionOpening = false;

  constructor(deps: ConversationManagerDeps) {
    this.config = { ...DEFAULT_CONVERSATION_CONFIG, ...deps.config };
    this.animation = deps.animation;
    this.bubble = deps.bubble;
    this.telemetry = deps.telemetry ?? new NullTelemetry();
    this.wakeWord = deps.wakeWord ?? null;
    this.speechRecognizer = deps.speechRecognizer ?? null;
    this.claudeCode = deps.claudeCode ?? null;
    // The dialogue layer is the mandatory transform
    // between Claude Code's raw output and the TTS.
    // It extracts [SPEAK]…[/SPEAK] blocks. If no layer
    // is wired, we instantiate a default that behaves
    // like the production layer.
    this.dialogueLayer = deps.dialogueLayer ?? new DialogueLayer();
    this.tts = deps.tts ?? null;
    this.audioPlayer = deps.audioPlayer ?? null;

    this.fsm = new ConversationStateMachine();
    this.offFsm = this.fsm.subscribe((from, to, trigger, at) => {
      this.onStateChanged(from, to, trigger, at);
    });
    // Phase 6: continuous-conversation session. While the session is
    // active the user speaks without a wake phrase; inactivity for
    // `sessionTimeoutMs` expires it (return to Idle, wake required again).
    this.session = new ConversationSessionManager({
      timeoutMs: this.config.sessionTimeoutMs,
      onExpire: () => this.onSessionExpired(),
    });
  }

  // ---- Public API -------------------------------------------------

  /** Current conversation state. */
  get state(): ConversationState {
    return this.fsm.state;
  }

  /** Current turn generation. Subsystems can compare incoming
   *  events' generation against this to drop stale events. */
  get generation(): number {
    return this.fsm.generation;
  }

  /** Subscribe to the event bus. Returns an unsubscribe. */
  subscribe(listener: ConversationEventListener): Unsubscribe {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /** Start the conversation system. Wakes the wake word
   *  detector (if present) and pushes the initial state
   *  to the animation adapter. Does NOT emit a
   *  `state_changed` event — the renderer is expected to
   *  read the initial state from `manager.state` after
   *  the boot, and emitting `from === to` is a "fake"
   *  transition that pollutes the event stream. */
  async start(): Promise<void> {
    await this.wakeWord?.start();
    this.animation.setRendererState(mapToRendererState(this.fsm.state));
  }

  /** Stop the conversation system. Cancels any in-flight
   *  turn, stops the wake word detector, returns to Idle. */
  async stop(): Promise<void> {
    this.cancelInternal("manual");
    this.session.deactivate();
    await this.wakeWord?.stop();
    await this.speechRecognizer?.stop();
  }

  // ---- Wake word → Listening transition ---------------------------

  /** Public hook for the wake word adapter. Translates the
   *  raw wake word event into a state transition. The two
   *  transitions (Idle → WakeDetected → Listening) fire
   *  synchronously — the FSM is deterministic and immediate.
   *  The renderer's "acknowledge" effect (a brief eye-widen,
   *  tiny head tilt, glow flash) is applied in response to
   *  the WakeDetected state_changed event and naturally
   *  fades as the next event flips the state to Listening.
   *  A future tunable acknowledge delay would belong in
   *  the renderer, not the manager. */
  onWakeWord(word: string, confidence: number): void {
    // The wake phrase opens (or continues) a conversation session. Once
    // a session is active the user speaks naturally without re-waking.
    this.session.touch();
    if (this.fsm.state !== "Idle" && this.fsm.state !== "Sleeping") return;
    const r1 = this.fsm.transition("WakeDetected", "wake_word");
    if (!r1.ok) return;
    this.emit({
      type: "wake_detected",
      word,
      confidence,
      at: performance.now(),
    });
    const r2 = this.fsm.transition("Listening", "wake_word");
    if (!r2.ok) {
      // Only legal ways out of WakeDetected are Listening,
      // Idle, or Error. Listening is the only happy path; if
      // we can't reach it, log a warning but don't throw.
      console.warn(
        "[conversation] wake → WakeDetected but WakeDetected → Listening failed:",
        r2,
      );
    }
  }

  // ---- STT → Listening → Thinking transition ----------------------

  /** Public hook for the STT adapter. A partial transcript
   *  update arrives every few hundred ms while the user is
   *  speaking. The manager forwards to the bubble and
   *  refreshes the silence timer. */
  onPartialTranscript(transcript: PartialTranscript): void {
    if (this.fsm.state !== "Listening" && this.fsm.state !== "Interrupted")
      return;
    if (this.isSelfSpeechActive()) return; // echo of our own TTS
    if (
      transcript.generation !== undefined &&
      transcript.generation !== this.currentGeneration
    )
      return;
    this.session.touch();
    this.currentUtterance = transcript.text;
    this.emit({ type: "transcript_partial", transcript });
    this.bubble.showPartial(transcript.text);
    this.armSilenceTimer();
  }

  /** Public hook for the STT adapter. The user has finished
   *  speaking. The manager transitions to Thinking and opens
   *  an LLM turn. */
  onFinalTranscript(transcript: PartialTranscript): void {
    if (this.fsm.state !== "Listening" && this.fsm.state !== "Interrupted")
      return;
    if (this.isSelfSpeechActive()) return; // echo of our own TTS
    if (
      transcript.generation !== undefined &&
      transcript.generation !== this.currentGeneration
    )
      return;
    this.session.touch();
    this.currentUtterance = transcript.text;
    this.disarmSilenceTimer();
    this.emit({ type: "transcript_final", transcript });
    this.bubble.freeze();
    this.fsm.transition("Thinking", "user_speech_end");
    this.openClaudeCodeTurn(transcript.text);
  }

  /** Public hook for the STT adapter. The user has gone
   *  silent for `silenceTimeoutMs` without a final transcript
   *  being produced. The manager treats this as end-of-
   *  speech and transitions to Thinking. */
  onSilenceTimeout(): void {
    if (this.fsm.state !== "Listening") return;
    this.disarmSilenceTimer();
    const utterance = this.currentUtterance.trim();
    if (utterance.length === 0) {
      // Empty utterance — go back to Idle.
      this.fsm.transition("Idle", "user_speech_end");
      return;
    }
    this.bubble.freeze();
    this.fsm.transition("Thinking", "user_speech_end");
    this.openClaudeCodeTurn(utterance);
  }

  // ---- Barge-in ---------------------------------------------------

  /** Public hook for any subsystem that detects the user
   *  speaking while the avatar is mid-turn. Cancels the
   *  LLM / TTS / audio player and returns to Listening. */
  interrupt(reason: InterruptReason = "user_speech"): void {
    if (
      this.fsm.state === "Idle" ||
      this.fsm.state === "Listening" ||
      this.fsm.state === "WakeDetected"
    )
      return;
    // A real barge-in means the user has taken over the mic — clear the
    // self-speech suppression so their follow-up speech is transcribed
    // instead of being mistaken for our own echo.
    this.inSelfSpeech = false;
    this.selfSpeechSuppressUntil = 0;
    this.cancelInternal(reason);
    const r = this.fsm.transition(
      "Interrupted",
      "interrupt",
      undefined,
      performance.now(),
    );
    if (!r.ok) return;
    this.emit({ type: "interrupted", reason, at: performance.now() });
    // Interrupted → Listening. The avatar's talking animation
    // crossfades back to listening; STT resumes.
    this.fsm.transition("Listening", "interrupt");
  }

  // ---- Debug / manual trigger ------------------------------------

  /** Force a transition. Used by the debug overlay AND by
   *  future manual hooks (settings, tray menu). Logs a
   *  warning if the transition is illegal so the developer
   *  can see why. */
  forceTransition(
    to: ConversationState,
    trigger: TransitionTrigger = "manual",
  ): void {
    const r = this.fsm.transition(to, trigger);
    if (!r.ok) {
      console.warn(
        `[conversation] illegal transition: ${r.from} → ${r.to} (${r.reason})`,
      );
    }
  }

  // ---- TTS pipeline entry points (Phase 5.2) -------------------
  //
  // The TTS in this project today runs in the Python brain:
  // the LLM produces text, Kokoro synthesises audio, and
  // the brain streams `tts_start` / `tts_audio` / `tts_end`
  // events over IPC. The shell's job is to drive the
  // state machine + the renderer in response. In a future
  // phase the shell will own the TTS and the ITTS
  // interface; for 5.2 the brain-driven audio chunks land
  // here. Every entry point is idempotent against spurious
  // events (a tts_start that arrives outside an active turn
  // is a no-op, etc.) so a duplicate IPC event cannot put
  // the avatar in the wrong state.

  /** TTS session is opening. Voice + sample rate + a
   *  generation id from the brain. The avatar transitions
   *  to Speaking and the audio player is asked to start
   *  a fresh playback session. */
  onTtsStart(voice: string, sampleRateHz: number, generationId: number): void {
    // `voice` and `sampleRateHz` are accepted on the
    // public API for symmetry with the future shell-
    // driven TTS, and so the adapter can pass the brain's
    // payload verbatim. The 5.2 audioPlayer is sample-rate
    // agnostic (it takes whatever the brain sends), so
    // neither value drives any behaviour today. They're
    // kept on the entry point so the ITTS path can read
    // them later without a signature change.
    void voice;
    void sampleRateHz;
    if (this.fsm.state !== "Thinking" && this.fsm.state !== "Speaking") {
      // Stray tts_start outside a turn. Log and drop.
      console.warn(
        `[conversation] onTtsStart in ${this.fsm.state} (gen ${generationId}) — ignored`,
      );
      return;
    }
    if (this.fsm.state === "Thinking") {
      this.disarmThinkingTimer();
      this.fsm.transition("Speaking", "tts_started");
    }
    // Enter the self-speech window: the mic now hears our own TTS.
    this.inSelfSpeech = true;
    this.audioPlayer?.startSession();
    this.emit({ type: "tts_started", at: performance.now() });
  }

  /** A PCM chunk has arrived from the brain. Push to the
   *  audio player. The `flush` flag is a hint from the
   *  brain that the chunk is the last in a sub-utterance;
   *  5.2 does not act on it (the audio player drains its
   *  own queue) but a future phase may use it for
   *  sub-sentence timing.
   *
   *  Phase 5.5: `visemes` carries the per-~20 ms ARKit viseme
   *  stream for this chunk; it rides on the emitted chunk so
   *  the audio player can drive phoneme-synced lip sync. */
  onTtsAudio(
    samples: Float32Array,
    sampleRateHz: number,
    flush: boolean,
    visemes?: number[],
  ): void {
    // `flush` is the brain's hint that this chunk is the
    // last in a sub-utterance. 5.2 does not act on it
    // (the audio player drains its own queue) but a
    // future phase may use it for sub-sentence timing.
    void flush;
    if (this.fsm.state !== "Speaking") {
      console.warn(`[conversation] onTtsAudio in ${this.fsm.state} — ignored`);
      return;
    }
    // Reset the TTS timeout — fresh audio means the TTS is
    // still alive.
    this.armTtsTimeout();
    const chunk: TtsAudioChunk = {
      samples,
      sampleRateHz,
      sentenceIndex: this.ttsSentenceIndex,
      visemes,
    };
    this.emit({ type: "tts_audio", chunk });
    this.audioPlayer?.enqueue(chunk);
  }

  /** TTS session ended. The `cancelled` flag is true if
   *  the brain cancelled (e.g. on a barge-in the brain
   *  sent); 5.2 treats both cases the same — the audio
   *  session ends, the avatar returns to Idle. */
  onTtsEnd(cancelled: boolean): void {
    if (this.fsm.state !== "Speaking") {
      console.warn(`[conversation] onTtsEnd in ${this.fsm.state} — ignored`);
      return;
    }
    this.disarmTtsTimeout();
    // Leave the self-speech window but keep suppressing VAD/STT for
    // `selfSpeechSuppressionMs` — the echo of our last sentence is still
    // being transcribed by the bridge and would otherwise loop back as a
    // new turn (ADR-031).
    this.inSelfSpeech = false;
    this.selfSpeechSuppressUntil =
      performance.now() + this.config.selfSpeechSuppressionMs;
    this.emit({
      type: "tts_ended",
      reason: cancelled ? "cancelled" : "tts_completed",
      at: performance.now(),
    });
    this.emit({
      type: "turn_ended",
      reason: cancelled ? "cancelled" : "tts_completed",
      at: performance.now(),
    });
    this.fsm.transition("Idle", "tts_completed");
  }

  // ---- VAD entry points (Phase 5.2) -----------------------------

  /** Voice activity detector says the user is speaking.
   *  In Listening: refresh the silence timer (the user is
   *  still talking, don't time out). In Speaking: barge-in
   *  — interrupt the TTS and return to Listening. In any
   *  other state: no-op. */
  onVadSpeech(): void {
    switch (this.fsm.state) {
      case "Listening":
      case "Interrupted":
        // User is mid-sentence; refresh the silence timer.
        this.session.touch();
        this.armSilenceTimer();
        break;
      case "Speaking":
      case "Thinking":
        // Barge-in. In Speaking the user interrupts our speech; in Thinking
        // the user interrupts while we're still reasoning. Both cancel the
        // turn and return to Listening so the user's new utterance is
        // captured instead of lost.
        //
        // ADR-037: passive capture has NO echo cancellation (ADR-028), so
        // while WE are speaking (or within the post-speech suppression
        // window) the mic hears our OWN TTS as "speech". Barging in on that
        // echo cuts the assistant off mid-sentence — the bubble shows the
        // full response but the spoken audio stops partway (especially in
        // noisy rooms where the echo clears the VAD threshold). Skip the
        // barge-in while `isSelfSpeechActive()` is true; only a real
        // interruption after we stop speaking (or an explicit interrupt)
        // barges in.
        if (!this.isSelfSpeechActive()) {
          this.interrupt("user_speech");
        }
        break;
      case "Idle":
        // Phase 6: continuous conversation. If a session is active the
        // user speaks without a wake phrase — VAD speech start wakes the
        // assistant directly into Listening.
        //
        // ADR-031: while we're speaking or just finished, the mic hears
        // our own TTS (no echo cancellation in passive capture), so this
        // VAD is the echo, not the user. Skip the auto-wake so our own
        // speech cannot open a new turn.
        if (this.session.isActive && !this.isSelfSpeechActive()) {
          this.session.touch();
          const r = this.fsm.transition("Listening", "user_speech_start");
          if (!r.ok) {
            console.warn(
              "[conversation] auto-wake Idle → Listening failed:",
              r,
            );
          }
        }
        // Else: no active session, or we're still in the self-speech
        // window — the user must say the wake phrase.
        break;
      case "WakeDetected":
      case "Muted":
      case "Sleeping":
      case "Error":
      case "Disconnected":
      case "ScreenUnderstanding":
      case "ToolExecution":
      case "Planning":
      case "Coding":
        // No-op. The user is talking to themselves.
        break;
    }
  }

  /** Voice activity detector says the user has gone
   *  silent. In Listening, the silence timer is what
   *  actually drives the Listening → Thinking
   *  transition; this hook is a no-op for now. (Future:
   *  the brain-side VAD may produce a more reliable
   *  end-of-speech signal than the manager's silence
   *  timer; in that case, this method would force the
   *  transition.) */
  onVadSilence(): void {
    // No-op in 5.2. The manager's silence timer is the
    // single source of end-of-speech today.
  }

  /** The continuous-conversation session timed out. Return to Idle and
   *  re-arm the wake word detector so the phrase is required again.
   *  Called by the ConversationSessionManager's inactivity timer. */
  private onSessionExpired(): void {
    console.info("[conversation] session expired — wake phrase required again");
    this.cancelInternal("manual");
    if (this.fsm.state !== "Idle") {
      this.fsm.transition("Idle", "manual");
    }
    this.animation.setRendererState(mapToRendererState(this.fsm.state));
    // Re-arm the wake word detector (Idle → WakeDetected path).
    void this.wakeWord?.start();
    this.emit({ type: "session_expired", at: performance.now() });
  }

  /** Mute toggle. Mutes the audio player without
   *  interrupting the turn. */
  setMuted(muted: boolean): void {
    this.audioPlayer?.setMuted(muted);
    if (muted) this.fsm.transition("Muted", "mute");
    else this.fsm.transition("Idle", "unmute");
  }

  /** Sleep toggle. Drops the wake word detector. */
  async setSleeping(sleeping: boolean): Promise<void> {
    if (sleeping) {
      await this.wakeWord?.stop();
      this.fsm.transition("Sleeping", "sleep");
    } else {
      await this.wakeWord?.start();
      this.fsm.transition("Idle", "wake_up");
    }
  }

  /** Backend connection state. Drives Disconnected transitions
   *  that put the avatar into Error glow. */
  setConnected(connected: boolean): void {
    if (connected) this.fsm.transition("Idle", "connect");
    else this.fsm.forceState("Disconnected", "disconnect");
  }

  // ---- State change handler ---------------------------------------

  private onStateChanged(
    from: ConversationState,
    to: ConversationState,
    _trigger: TransitionTrigger,
    at: number,
  ): void {
    // 1. Push the renderer state (visual glow + mood).
    this.animation.setRendererState(mapToRendererState(to));
    // 2. Hint the idle state machine.
    const hint = mapToIdleStateHint(to);
    if (hint) this.animation.hintIdleState(hint);
    // 3. State-specific side effects.
    switch (to) {
      case "Listening": {
        this.currentGeneration = this.fsm.generation;
        this.claudeCodeAccumulated = "";
        this.sentenceBuffer = "";
        this.ttsSentenceIndex = 0;
        // A fresh turn: drop the previous turn's spoken text so the bubble
        // and the next reply start clean (otherwise the bubble accumulates
        // every turn's speech forever).
        this.spokenAccumulated = "";
        this.bubble.showPartial("");
        this.armSilenceTimer();
        // The wake word adapter stops the wake word detector
        // when it fires; the manager's job is to drive the
        // STT side. If no STT is wired, this is a no-op.
        if (this.speechRecognizer) {
          void this.speechRecognizer.start(this.currentGeneration);
        }
        break;
      }
      case "Thinking": {
        // The cap timer ensures we don't get stuck in Thinking
        // if the LLM is slow (or, in 5.2 mode where the brain
        // drives everything, the brain never sends a tts_start).
        // On cap, transition to Error with a "thinking_timeout"
        // message — the avatar returns to error state and a
        // future recovery layer can apologise.
        this.thinkingTimer = setTimeout(() => {
          if (this.fsm.state !== "Thinking") return;
          this.onClaudeCodeError("thinking_timeout");
        }, this.config.thinkingCapMs);
        break;
      }
      case "Speaking": {
        // The talking animation hint and the bubble continue
        // streaming. The TTS handle is already open; the
        // first sentence enqueue happens when Claude Code
        // emits its first token (raw or spoken).
        this.animation.setMouthActivity(true);
        this.bubble.showStreaming(this.spokenAccumulated);
        this.armTtsTimeout();
        break;
      }
      case "Idle": {
        this.disarmSilenceTimer();
        this.disarmThinkingTimer();
        this.disarmTtsTimeout();
        this.bubble.hide();
        this.animation.setMouthActivity(false);
        if (this.fsm.state === "Idle") {
          // Re-arm the wake word if it was disabled.
          void this.wakeWord?.start();
        }
        break;
      }
      case "Muted":
        this.audioPlayer?.setMuted(true);
        break;
      case "Sleeping":
        this.bubble.hide();
        break;
      case "Error":
        this.bubble.hide();
        this.animation.setMouthActivity(false);
        break;
      case "Disconnected":
        this.bubble.hide();
        this.animation.setMouthActivity(false);
        break;
      case "WakeDetected":
      case "Interrupted":
      case "ScreenUnderstanding":
      case "ToolExecution":
      case "Planning":
      case "Coding":
        // No state-specific side effects yet.
        break;
    }
    this.emit({ type: "state_changed", from, to, at });
    this.telemetry.recordEvent({ type: "state_changed", from, to, at });
  }

  // ---- Claude Code turn ------------------------------------------

  private openClaudeCodeTurn(utterance: string): void {
    const cc = this.claudeCode;
    if (!cc) {
      // No shell-driven Claude Code. The brain runs
      // Claude Code and streams audio via onTtsStart /
      // onTtsAudio / onTtsEnd. The FSM stays in Thinking
      // until the brain's first tts_start event arrives.
      // The thinkingCap will fire if the brain never
      // sends one — see onStateChanged → Thinking.
      return;
    }
    const dl = this.dialogueLayer;
    this.claudeCodeAccumulated = "";
    dl.reset();
    this.sentenceBuffer = "";
    this.ttsSentenceIndex = 0;
    void cc
      .startTurn({
        utterance,
        generation: this.currentGeneration,
        personalityHints: this.config.personalityHints,
      })
      .then((handle) => {
        this.currentClaudeCodeHandle = handle;
        handle.onToken((token) => this.onClaudeCodeToken(token));
        handle.onSpeak((spoken) => this.onSpokenToken(spoken));
        handle.onEnd(() => this.onClaudeCodeEnd());
        handle.onError((msg) => this.onClaudeCodeError(msg));
      })
      .catch((err: unknown) => {
        this.onClaudeCodeError(
          err instanceof Error ? err.message : String(err),
        );
      });
  }

  /** Raw Claude Code token arrived. Run it through the
   *  dialogue layer to extract the spoken text. */

  /** Raw Claude Code token arrived. Run it through the
   *  dialogue layer to extract the spoken text. */
  private onClaudeCodeToken(token: ClaudeCodeToken): void {
    if (this.fsm.state !== "Thinking" && this.fsm.state !== "Speaking") return;
    this.claudeCodeAccumulated = token.rawAccumulated;
    this.emit({ type: "claude_code_token", token });
    this.telemetry.recordEvent({ type: "claude_code_token", token });
    // Run the raw token through the dialogue layer. The
    // layer extracts [SPEAK]…[/SPEAK] blocks and emits the
    // spoken text. We accumulate the spoken text in the
    // sentence buffer and feed complete sentences to TTS.
    const spoken = this.dialogueLayer.processToken(token);
    if (spoken.length > 0) {
      this.appendSpokenText(spoken);
    }
    // The first non-empty token transitions us into Speaking.
    if (
      this.fsm.state === "Thinking" &&
      (spoken.length > 0 || this.claudeCodeAccumulated.length > 0)
    ) {
      this.disarmThinkingTimer();
      this.fsm.transition("Speaking", "claude_code_first_token");
      this.emit({ type: "claude_code_first_token", at: performance.now() });
    }
  }

  /** Spoken-text token (already through the dialogue
   *  layer) arrived. Feed it to the speech bubble and
   *  the sentence-segmenter. */
  private onSpokenToken(spoken: SpokenToken): void {
    if (this.fsm.state !== "Thinking" && this.fsm.state !== "Speaking") return;
    this.appendSpokenText(spoken.text);
    if (this.fsm.state === "Thinking" && spoken.text.length > 0) {
      this.disarmThinkingTimer();
      this.fsm.transition("Speaking", "claude_code_first_token");
      this.emit({ type: "claude_code_first_token", at: performance.now() });
    }
  }

  /** Append spoken text to the bubble + sentence buffer.
   *  The buffer is segmented on sentence boundaries;
   *  complete sentences are enqueued to TTS. */
  private appendSpokenText(text: string): void {
    if (text.length === 0) return;
    // Update the bubble with the spoken text. The bubble
    // sees the rewritten (in-character) text, not the
    // raw engineering prose.
    this.bubble.showStreaming(this.spokenAccumulated + text);
    this.spokenAccumulated += text;
    // Segment the buffer on sentence boundaries. Naive but
    // good enough for 5.1; a future chunk can swap in a
    // smarter splitter (see CONVERSATION.md open questions).
    this.sentenceBuffer += text;
    const { complete, remainder } = this.segmentSentences(this.sentenceBuffer);
    for (const s of complete) {
      this.enqueueTtsSentence(s);
    }
    this.sentenceBuffer = remainder;
  }

  private onClaudeCodeEnd(): void {
    this.currentClaudeCodeHandle = null;
    // Flush any remaining state in the dialogue layer.
    const tail = this.dialogueLayer.flush();
    if (tail.length > 0) {
      this.appendSpokenText(tail);
    }
    this.emit({ type: "claude_code_completed", at: performance.now() });
    // Flush any remaining buffered sentence.
    if (this.sentenceBuffer.trim().length > 0) {
      this.enqueueTtsSentence(this.sentenceBuffer);
      this.sentenceBuffer = "";
    }
    // TTS end will be signalled by the TTS handle's onEnd.
    // Until then, stay in Speaking.
  }

  private onClaudeCodeError(msg: string): void {
    this.currentClaudeCodeHandle = null;
    this.emit({
      type: "claude_code_error",
      message: msg,
      at: performance.now(),
    });
    this.telemetry.recordError(msg, true);
    this.fsm.transition("Error", "claude_code_error");
    this.emit({
      type: "error",
      message: msg,
      recoverable: true,
      at: performance.now(),
    });
  }

  // ---- TTS turn ---------------------------------------------------

  private enqueueTtsSentence(text: string): void {
    if (!this.tts) {
      // 5.1: no TTS wired. Skip silently.
      return;
    }
    const sentence: TtsSentence = {
      text,
      index: this.ttsSentenceIndex++,
      startedAt: performance.now(),
    };
    this.emit({ type: "tts_requested", sentence });
    if (this.currentTtsHandle) {
      // Session is already open. Enqueue directly.
      this.currentTtsHandle.enqueue(sentence);
      return;
    }
    // Session is being opened (or hasn't been started yet).
    // Queue the sentence and make sure a session is
    // opening. The session's startSession promise resolves
    // to a handle; the .then callback drains the queue.
    this.pendingTtsSentences.push(sentence);
    if (!this.ttsSessionOpening) {
      this.ttsSessionOpening = true;
      this.openTtsSession();
    }
  }

  private async openTtsSession(): Promise<void> {
    if (!this.tts) {
      this.ttsSessionOpening = false;
      return;
    }
    const comp = this.getActiveCompanionVoice();
    try {
      const handle = await this.tts.startSession({
        voice: comp.voice,
        speed: comp.speed,
        sampleRateHz: 24000,
        generation: this.currentGeneration,
      });
      this.currentTtsHandle = handle;
      handle.onAudio((chunk) => this.onIttsAudio(chunk));
      handle.onEnd(() => this.onIttsEnd("tts_completed"));
      handle.onError((msg) => this.onTtsError(msg));
      this.emit({ type: "tts_started", at: performance.now() });
      // Drain anything that was queued while we were
      // opening the session. Using a swap so any further
      // enqueue after drain goes through the now-open
      // session's direct path.
      const queued = this.pendingTtsSentences;
      this.pendingTtsSentences = [];
      for (const s of queued) {
        handle.enqueue(s);
      }
    } catch (err) {
      this.onTtsError(err instanceof Error ? err.message : String(err));
    } finally {
      this.ttsSessionOpening = false;
    }
  }

  private onIttsAudio(chunk: TtsAudioChunk): void {
    this.emit({ type: "tts_audio", chunk });
    this.audioPlayer?.enqueue(chunk);
    // Reset the per-turn TTS timeout on every audio chunk —
    // the TTS is still alive.
    this.armTtsTimeout();
  }

  private onIttsEnd(reason: TurnEndReason): void {
    this.currentTtsHandle = null;
    this.disarmTtsTimeout();
    this.emit({ type: "tts_ended", reason, at: performance.now() });
    this.emit({ type: "turn_ended", reason, at: performance.now() });
    this.fsm.transition("Idle", "tts_completed");
  }

  private onTtsError(msg: string): void {
    this.currentTtsHandle = null;
    this.disarmTtsTimeout();
    this.emit({
      type: "error",
      message: msg,
      recoverable: true,
      at: performance.now(),
    });
    this.telemetry.recordError(msg, true);
    this.fsm.transition("Error", "tts_error");
  }

  // ---- Cancellation / interruption --------------------------------

  private cancelInternal(_reason: InterruptReason): void {
    this.disarmSilenceTimer();
    this.disarmThinkingTimer();
    this.disarmTtsTimeout();
    this.currentClaudeCodeHandle?.cancel();
    this.currentClaudeCodeHandle = null;
    this.currentTtsHandle?.cancel();
    this.currentTtsHandle = null;
    this.audioPlayer?.interrupt();
    // Drop any sentences queued while a TTS session was opening. If a turn
    // is interrupted mid-open, the stale queue would otherwise drain into
    // the NEXT turn's session and play the old response after the barge-in.
    this.pendingTtsSentences = [];
    this.ttsSessionOpening = false;
  }

  // ---- Timers -----------------------------------------------------

  private armSilenceTimer(): void {
    this.disarmSilenceTimer();
    this.silenceTimer = setTimeout(() => {
      this.silenceTimer = null;
      this.onSilenceTimeout();
    }, this.config.silenceTimeoutMs);
  }
  private disarmSilenceTimer(): void {
    if (this.silenceTimer) {
      clearTimeout(this.silenceTimer);
      this.silenceTimer = null;
    }
  }
  private disarmThinkingTimer(): void {
    if (this.thinkingTimer) {
      clearTimeout(this.thinkingTimer);
      this.thinkingTimer = null;
    }
  }
  private armTtsTimeout(): void {
    this.disarmTtsTimeout();
    this.ttsTimer = setTimeout(() => {
      this.ttsTimer = null;
      this.onTtsError("tts_timeout");
    }, this.config.ttsTimeoutMs);
  }
  private disarmTtsTimeout(): void {
    if (this.ttsTimer) {
      clearTimeout(this.ttsTimer);
      this.ttsTimer = null;
    }
  }

  // ---- Helpers ----------------------------------------------------

  /** True while the assistant is speaking or within the post-speech
   *  suppression window. During this time VAD-triggered auto-wake and STT
   *  transcripts are treated as the assistant's own echo and ignored —
   *  otherwise the assistant transcribes its own TTS and re-responds to it
   *  in an endless loop (ADR-031). */
  private isSelfSpeechActive(): boolean {
    return (
      this.inSelfSpeech || performance.now() < this.selfSpeechSuppressUntil
    );
  }

  private segmentSentences(buf: string): {
    complete: string[];
    remainder: string;
  } {
    // Find the index of the last sentence terminator. The
    // buffer up to and including that terminator is the
    // "complete" prefix; everything after is the
    // "remainder" we keep in the buffer for the next token.
    // This is naive but good enough for 5.1.
    let lastTerminator = -1;
    for (let i = buf.length - 1; i >= 0; i -= 1) {
      const c = buf[i];
      if (c === "." || c === "!" || c === "?" || c === "\n") {
        lastTerminator = i;
        break;
      }
    }
    if (lastTerminator === -1) {
      return { complete: [], remainder: buf };
    }
    const completePart = buf.slice(0, lastTerminator + 1);
    const remainder = buf.slice(lastTerminator + 1);
    // Split the complete prefix into individual sentences.
    const sentences: string[] = [];
    let last = 0;
    for (let i = 0; i < completePart.length; i += 1) {
      const c = completePart[i];
      if (c === "." || c === "!" || c === "?" || c === "\n") {
        const s = completePart.slice(last, i + 1).trim();
        if (s.length > 0) sentences.push(s);
        last = i + 1;
      }
    }
    return { complete: sentences, remainder };
  }

  private getActiveCompanionVoice(): { voice: string; speed: number } {
    // 5.1: read from a side-channel or fall back to defaults.
    // The voice block is on the companion manifest, but the
    // manager is decoupled from the manifest reader. Future
    // work: pass the active voice in through the deps.
    return { voice: "af_heart", speed: 1.0 };
  }

  private emit(event: ConversationEvent): void {
    for (const l of this.listeners) {
      try {
        l(event);
      } catch (err) {
        console.error("[conversation] listener threw:", err);
      }
    }
  }

  // ---- Test seams -------------------------------------------------

  /** Test-only: directly push a partial transcript without
   *  going through the STT subsystem. */
  __test_pushPartial(text: string): void {
    this.onPartialTranscript({
      text,
      utteranceId: "test",
      isFinal: false,
      receivedAt: performance.now(),
    });
  }

  /** Test-only: directly push a final transcript. */
  __test_pushFinal(text: string): void {
    this.onFinalTranscript({
      text,
      utteranceId: "test",
      isFinal: true,
      receivedAt: performance.now(),
    });
  }

  /** Inject the IClaudeCode implementation. Idempotent:
   *  a second call replaces the previous binding. Used
   *  by App.tsx to wire the BrainClaudeCode adapter once
   *  the TauriEventBus is ready. The `__test__` prefix
   *  is a misnomer — this is a production seam, not
   *  test-only — but the naming convention signals
   *  "use with care, this bypasses the constructor
   *  pattern". */
  __test__setClaudeCode(cc: IClaudeCode): void {
    this.claudeCode = cc;
  }

  /** Dispose. Cancels everything and detaches listeners. */
  dispose(): void {
    this.cancelInternal("manual");
    this.offFsm();
    this.listeners.clear();
    void this.wakeWord?.stop();
    void this.speechRecognizer?.stop();
  }
}
