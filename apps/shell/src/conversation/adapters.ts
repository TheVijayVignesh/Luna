/**
 * Adapters — bridge the existing renderer controllers
 * (AnimationController, SpeechBubbleController) and the
 * browser APIs (WebAudio) into the conversation interfaces
 * the ConversationManager depends on.
 *
 * Each adapter is a thin object that holds a reference to
 * its target and implements the corresponding interface.
 * No business logic lives here — just delegation + the
 * minimal glue the manager needs.
 */

import type {
  IConversationAnimation,
  IConversationBubble,
  IConversationTelemetry,
  IAudioPlayer,
  ConversationEvent,
} from "./interfaces";
import type { MappedRendererState } from "./types";
import type { TtsAudioChunk } from "./types";

/** Adapter for the existing AnimationController. The manager
 *  never imports AnimationController directly; it only sees
 *  the `IConversationAnimation` interface. */
export class AnimationAdapter implements IConversationAnimation {
  constructor(
    private readonly animation: {
      setState: (s: import("../companion/types").CompanionState) => void;
      hintIdleState: (name: string) => void;
    },
  ) {}

  setRendererState(state: MappedRendererState): void {
    this.animation.setState(state);
  }

  hintIdleState(name: string): void {
    this.animation.hintIdleState(name);
  }

  setMouthActivity(_active: boolean): void {
    // 5.1: the mouth amplitude is driven by tts_audio chunks
    // via the SceneRoot.onTtsAmplitude() hook. A future
    // version may keep the mouth "ready" between chunks.
  }
}

/** Adapter for the existing SpeechBubbleController. */
export class SpeechBubbleAdapter implements IConversationBubble {
  constructor(
    private readonly bubble: {
      show: (text: string) => void;
      hide: () => void;
    },
  ) {}

  showPartial(text: string): void {
    // Phase 5.1: the existing bubble only knows "show" and
    // "hide." We use show() for partials and treat the bubble
    // as a single-text display. Future work: a real
    // streaming bubble that can update its text in place.
    if (text.length > 0) this.bubble.show(text + "…");
  }

  showStreaming(text: string): void {
    this.bubble.show(text);
  }

  freeze(): void {
    // No-op for the existing controller; the bubble stays
    // visible until hide() is called.
  }

  hide(): void {
    this.bubble.hide();
  }
}

/** WebAudio-based IAudioPlayer. The manager hands it PCM
 *  float32 mono chunks; the player queues them and plays
 *  them through the default output. Interruption clears
 *  the queue and stops the current source.
 *
 *  Phase 5.5: each chunk may carry a per-~20 ms ARKit viseme
 *  stream (`chunk.visemes`). The player schedules viseme
 *  callbacks in sync with playback so the avatar's mouth is
 *  driven by real phonemes, not amplitude faking. */
export class WebAudioPlayer implements IAudioPlayer {
  private ctx: AudioContext | null = null;
  private queue: TtsAudioChunk[] = [];
  private currentSource: AudioBufferSourceNode | null = null;
  private playing = false;
  private muted = false;
  private resolveDrained: (() => void) | null = null;
  private drainPromise: Promise<void> | null = null;
  private visemeTimers: number[] = [];
  private readonly onViseme: ((viseme: number) => void) | null;

  constructor(opts: { onViseme?: (viseme: number) => void } = {}) {
    this.onViseme = opts.onViseme ?? null;
  }

  private ensureCtx(): AudioContext {
    if (this.ctx) return this.ctx;
    const Ctor =
      window.AudioContext ||
      (window as unknown as { webkitAudioContext: typeof AudioContext })
        .webkitAudioContext;
    if (!Ctor) throw new Error("WebAudio not available");
    this.ctx = new Ctor();
    return this.ctx;
  }

  startSession(): void {
    this.interrupt();
    this.playing = true;
    this.drainPromise = new Promise<void>((resolve) => {
      this.resolveDrained = resolve;
    });
  }

  /** Enqueue a PCM chunk for playback.
   *
   *  Chunks may arrive with gaps (the brain synthesises each sentence
   *  separately, so a chunk can arrive seconds after the previous one
   *  finished). The session stays OPEN from `startSession()` until
   *  `interrupt()`; a momentary empty queue must NOT close it, or later
   *  chunks would be dropped and the turn's speech would cut out
   *  mid-response. */
  enqueue(chunk: TtsAudioChunk): void {
    if (!this.playing) return;
    this.queue.push(chunk);
    this.pump();
  }

  private pump(): void {
    if (this.currentSource) return;
    const next = this.queue.shift();
    if (!next) {
      // Queue momentarily drained (next sentence still synthesising).
      // Keep the session open so the next chunk plays when it arrives;
      // do NOT set playing=false here — that would drop every
      // subsequent chunk for the turn.
      if (this.resolveDrained) {
        this.resolveDrained();
        this.resolveDrained = null;
      }
      return;
    }
    try {
      const ctx = this.ensureCtx();
      void ctx.resume();
      const buffer = ctx.createBuffer(
        1,
        next.samples.length,
        next.sampleRateHz,
      );
      // copyToChannel wants Float32Array<ArrayBuffer>; the
      // TTS may hand us Float32Array<ArrayBufferLike> (e.g.
      // backed by a SharedArrayBuffer in some backends).
      // Copy into a plain Float32Array to satisfy the type.
      const plain = new Float32Array(next.samples);
      buffer.copyToChannel(plain, 0, 0);
      const source = ctx.createBufferSource();
      source.buffer = buffer;
      source.connect(ctx.destination);
      source.onended = () => {
        this.currentSource = null;
        this.pump();
      };
      this.currentSource = source;
      if (this.muted) {
        // Mute the buffer without dropping it.
        const gain = ctx.createGain();
        gain.gain.value = 0;
        source.disconnect();
        source.connect(gain);
        gain.connect(ctx.destination);
      }
      source.start();
      // Schedule the chunk's viseme stream in sync with playback.
      this.scheduleVisemes(next);
    } catch (err) {
      console.warn("[audio] playback failed:", err);
      this.currentSource = null;
      this.pump();
    }
  }

  /** Schedule one viseme callback per ~20 ms frame of the chunk,
   *  starting at the moment the chunk begins playing. */
  private scheduleVisemes(chunk: TtsAudioChunk): void {
    this.clearVisemeTimers();
    const visemes = chunk.visemes;
    if (!this.onViseme || !visemes || visemes.length === 0) return;
    const frameMs = 20;
    const t0 = performance.now();
    for (let i = 0; i < visemes.length; i += 1) {
      const at = t0 + i * frameMs;
      const viseme = visemes[i] ?? 0;
      this.visemeTimers.push(
        window.setTimeout(
          () => {
            this.onViseme?.(viseme);
          },
          Math.max(0, at - performance.now()),
        ),
      );
    }
  }

  private clearVisemeTimers(): void {
    for (const t of this.visemeTimers) window.clearTimeout(t);
    this.visemeTimers = [];
  }

  interrupt(): void {
    this.queue.length = 0;
    this.clearVisemeTimers();
    if (this.currentSource) {
      try {
        this.currentSource.stop();
      } catch {
        /* already stopped */
      }
      this.currentSource = null;
    }
    this.playing = false;
    if (this.resolveDrained) {
      this.resolveDrained();
      this.resolveDrained = null;
    }
  }

  whenDrained(): Promise<void> {
    if (!this.drainPromise) {
      this.drainPromise = Promise.resolve();
    }
    return this.drainPromise;
  }

  setMuted(muted: boolean): void {
    this.muted = muted;
    if (muted && this.currentSource) {
      // Mute the playing source by detaching it from destination.
      try {
        this.currentSource.disconnect();
      } catch {
        /* already disconnected */
      }
    }
  }
}

/** Console-only telemetry. Logs every event at info level.
 *  Production will swap in a metrics-pipeline telemetry
 *  (already in the design — the manager's interface is
 *  fixed; the implementation is replaceable). */
export class ConsoleTelemetry implements IConversationTelemetry {
  private readonly verbose: boolean;

  constructor(verbose = false) {
    this.verbose = verbose;
  }

  recordEvent(event: ConversationEvent): void {
    if (this.verbose) {
      console.info(`[conversation] ${event.type}`, event);
    } else if (
      event.type === "state_changed" ||
      event.type === "interrupted" ||
      event.type === "turn_ended"
    ) {
      console.info(`[conversation] ${event.type}`, event);
    }
  }

  recordError(message: string, recoverable: boolean): void {
    console.warn(
      `[conversation] error (recoverable=${recoverable}): ${message}`,
    );
  }
}
