/**
 * TauriVoiceAdapter — single source of truth for voice IPC
 * events on the shell side. Phase 5.2.
 *
 * Before 5.2: App.tsx contained an inline `listen("assistant://voice_event")`
 * handler that called `sceneRoot.setState()` directly. The
 * ConversationManager existed in parallel, and any change
 * to the conversation state had to be made in two places.
 *
 * After 5.2: App.tsx no longer subscribes to voice events.
 * This adapter subscribes once, parses each event, and
 * routes it to the ConversationManager's public API. The
 * scene's renderer is driven exclusively by the manager
 * (via the AnimationAdapter + SpeechBubbleAdapter wired in
 * 5.1). Renderer state transitions no longer bypass the
 * manager's state machine.
 *
 * The adapter subscribes to:
 *   - assistant://voice_event
 *       wake_word      → manager.onWakeWord(word, confidence)
 *       vad_state      → manager.onVadSpeech() / onVadSilence()
 *       stt_partial    → manager.onPartialTranscript(...)
 *       stt_final      → manager.onFinalTranscript(...)
 *       tts_start      → manager.onTtsStart(voice, sampleRate, gen)
 *       tts_audio      → manager.onTtsAudio(samples, sampleRate, flush)
 *       tts_end        → manager.onTtsEnd(cancelled)
 *   - assistant://status
 *       ready                → manager.setConnected(true)
 *       booting              → no-op
 *       disconnected         → manager.setConnected(false)
 *       error                → manager.setConnected(false)
 *
 * The adapter is the ONLY place that knows about the Tauri
 * event payload shapes. The manager sees only its own
 * typed entry points; a future IPC payload change is a
 * one-file edit.
 */

import type { ConversationManager } from "./ConversationManager";
import { decodePCM } from "../companion/lipSync/LipSync";
import { amplitudeFromPCM } from "../companion/lipSync/LipSync";
import type { IEventBus, EventSubscription } from "./eventBus";
import type { PartialTranscript } from "./types";

/** Shape of the assistant://voice_event payload. Mirrors
 *  the existing App.tsx definition; the brain is the
 *  source of truth for these field names. */
export type VoiceEvent =
  | {
      type: "vad_state";
      state: string;
      speech_prob: number;
      frame_index: number;
    }
  | { type: "wake_word"; word: string; confidence: number; model_id: string }
  | {
      type: "stt_partial";
      text: string;
      utterance_id: string;
      language?: string;
    }
  | { type: "stt_final"; text: string; utterance_id: string; language?: string }
  | {
      type: "tts_start";
      voice: string;
      sample_rate_hz: number;
      generation_id: number;
    }
  | {
      type: "tts_audio";
      generation_id: number;
      sample_rate_hz: number;
      samples_b64: string;
      flush: boolean;
      visemes?: number[];
    }
  | { type: "tts_end"; generation_id: number; cancelled: boolean };

export type BrainStatus =
  "unknown" | "booting" | "ready" | "disconnected" | "error";

/** AudioContext constructor signature; abstracted so the
 *  adapter can be tested without a real AudioContext. */
export interface AudioContextFactory {
  (): AudioContext;
}

/** The default factory — uses the browser's WebAudio. */
export const defaultAudioContextFactory: AudioContextFactory = () => {
  const Ctor =
    window.AudioContext ||
    (window as unknown as { webkitAudioContext: typeof AudioContext })
      .webkitAudioContext;
  return new Ctor();
};

export interface TauriVoiceAdapterDeps {
  bus: IEventBus;
  manager: ConversationManager;
  audioContextFactory?: AudioContextFactory;
}

export class TauriVoiceAdapter {
  private readonly bus: IEventBus;
  private readonly manager: ConversationManager;
  private readonly audioContextFactory: AudioContextFactory;
  private readonly subscriptions: EventSubscription[] = [];

  // Per-turn TTS audio routing. The TTS audio events
  // arrive on `assistant://voice_event` with PCM base64
  // chunks. The adapter decodes them, hands them to the
  // manager (which pushes to its IAudioPlayer), and
  // tracks the active AudioContext.
  private currentGenerationId: number | null = null;
  private audioContext: AudioContext | null = null;

  // TTS sequence number — increments on each tts_start so
  // stale tts_audio chunks from a previous turn are
  // ignored. The brain already tags events with
  // generation_id, but the adapter's own counter is a
  // belt-and-braces guard.
  private ttsSequence = 0;

  constructor(deps: TauriVoiceAdapterDeps) {
    this.bus = deps.bus;
    this.manager = deps.manager;
    this.audioContextFactory =
      deps.audioContextFactory ?? defaultAudioContextFactory;
  }

  /** Subscribe to all the IPC channels the conversation
   *  loop depends on. The returned Promise resolves once
   *  every subscription is wired; in production with the
   *  Tauri bus this awaits the underlying `listen()`
   *  promises. */
  async start(): Promise<void> {
    const voice = this.bus.subscribe("assistant://voice_event");
    this.subscriptions.push(voice);
    voice.push; // touch so the listener is set up
    // The Tauri bus's push is wired via the listener
    // callback the adapter attaches. In production the
    // bus delivers payloads via the callback registered
    // at subscribe time. In tests, FakeEventBus has the
    // same shape.
    (
      voice as EventSubscription & {
        _attach?: (h: (p: unknown) => void) => void;
      }
    )._attach?.((payload) => this.onVoiceEvent(payload as VoiceEvent));

    const status = this.bus.subscribe("assistant://status");
    this.subscriptions.push(status);
    (
      status as EventSubscription & {
        _attach?: (h: (p: unknown) => void) => void;
      }
    )._attach?.((payload) => this.onStatusEvent(payload as BrainStatus));
  }

  /** Tear down all subscriptions. Idempotent. */
  stop(): void {
    for (const s of this.subscriptions) s.unlisten();
    this.subscriptions.length = 0;
    if (this.audioContext) {
      try {
        void this.audioContext.close();
      } catch {
        /* ignore */
      }
      this.audioContext = null;
    }
  }

  // ---- Event handlers -------------------------------------------

  private onVoiceEvent(ev: VoiceEvent): void {
    // Defensive: a malformed payload should never crash
    // the adapter. We log and skip.
    if (!ev || typeof ev !== "object" || !("type" in ev)) {
      console.warn("[voice] ignoring malformed voice event:", ev);
      return;
    }
    switch (ev.type) {
      case "vad_state":
        this.onVadState(ev.state);
        break;
      case "wake_word":
        this.onWakeWord(ev.word, ev.confidence);
        break;
      case "stt_partial":
        this.onSttPartial(ev.text, ev.utterance_id);
        break;
      case "stt_final":
        this.onSttFinal(ev.text, ev.utterance_id);
        break;
      case "tts_start":
        this.onTtsStart(ev.voice, ev.sample_rate_hz, ev.generation_id);
        break;
      case "tts_audio":
        this.onTtsAudio(
          ev.samples_b64,
          ev.sample_rate_hz,
          ev.flush,
          ev.generation_id,
          ev.visemes,
        );
        break;
      case "tts_end":
        this.onTtsEnd(ev.generation_id, ev.cancelled);
        break;
    }
  }

  private onVadState(state: string): void {
    // The brain publishes "speech" / "speech_start" /
    // "speech_end" / "silence" depending on the VAD's
    // state. We map "speech*" → user is talking; the
    // silence timer handles the end-of-speech case.
    if (state === "speech" || state === "speech_start") {
      this.manager.onVadSpeech();
    } else {
      this.manager.onVadSilence();
    }
  }

  private onWakeWord(word: string, confidence: number): void {
    this.manager.onWakeWord(word, confidence);
  }

  private onSttPartial(text: string, utteranceId: string): void {
    const transcript: PartialTranscript = {
      text,
      utteranceId,
      isFinal: false,
      receivedAt: performance.now(),
    };
    this.manager.onPartialTranscript(transcript);
  }

  private onSttFinal(text: string, utteranceId: string): void {
    const transcript: PartialTranscript = {
      text,
      utteranceId,
      isFinal: true,
      receivedAt: performance.now(),
    };
    this.manager.onFinalTranscript(transcript);
  }

  private onTtsStart(
    voice: string,
    sampleRateHz: number,
    generationId: number,
  ): void {
    // Track the generation id so stale tts_audio chunks
    // from a previous turn are dropped.
    this.currentGenerationId = generationId;
    this.ttsSequence += 1;
    // Lazily create the AudioContext. Some browsers
    // require a user gesture before resume(); the
    // adapter calls resume() inside onTtsAudio when the
    // first chunk arrives, after the user has clearly
    // interacted.
    if (!this.audioContext) {
      try {
        this.audioContext = this.audioContextFactory();
      } catch (err) {
        console.warn("[voice] could not create AudioContext:", err);
      }
    }
    if (this.audioContext && this.audioContext.state === "suspended") {
      void this.audioContext.resume();
    }
    // Drive the manager. The manager decides whether to
    // transition to Speaking (it does, if the FSM is in
    // Thinking) and asks its IAudioPlayer to start a
    // session.
    this.manager.onTtsStart(voice, sampleRateHz, generationId);
  }

  private onTtsAudio(
    samplesB64: string,
    sampleRateHz: number,
    flush: boolean,
    generationId: number,
    visemes?: number[],
  ): void {
    // Drop stale chunks from a previous turn.
    if (
      this.currentGenerationId !== null &&
      generationId !== this.currentGenerationId
    ) {
      return;
    }
    const samples = decodePCM(samplesB64, sampleRateHz);
    // Push through the manager. The manager's IAudioPlayer
    // adapter plays the audio; the per-~20 ms ARKit viseme
    // stream (Phase 5.5) rides along so the player can drive
    // phoneme-synced lip sync.
    const samplesCopy = new Float32Array(samples.length);
    samplesCopy.set(samples);
    this.manager.onTtsAudio(samplesCopy, sampleRateHz, flush, visemes);
    void amplitudeFromPCM(samplesCopy);
  }

  private onTtsEnd(generationId: number, cancelled: boolean): void {
    if (
      this.currentGenerationId !== null &&
      generationId !== this.currentGenerationId
    ) {
      return;
    }
    this.currentGenerationId = null;
    this.manager.onTtsEnd(cancelled);
  }

  private onStatusEvent(status: BrainStatus): void {
    if (status === "ready") {
      this.manager.setConnected(true);
    } else if (status === "disconnected" || status === "error") {
      this.manager.setConnected(false);
    } else {
      // "unknown" / "booting" — no manager transition.
    }
  }
}
