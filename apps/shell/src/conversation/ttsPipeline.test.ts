/**
 * TTS pipeline entry-point tests — these tests pin the
 * contract the App.tsx voice-event handler used to
 * implement directly. In Phase 5.2 the same behaviour is
 * driven by the TauriVoiceAdapter, but the manager
 * exposes dedicated public methods so the manager owns
 * the state transitions and renderer effects.
 *
 * If any of these tests fail after a refactor, the
 * parallel-path bug has come back: the renderer is
 * receiving state changes that didn't go through the
 * ConversationManager's state machine.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ConversationManager } from "./ConversationManager";
import type {
  IAudioPlayer,
  IConversationAnimation,
  IConversationBubble,
  IConversationTelemetry,
  IWakeWord,
  ISpeechRecognizer,
} from "./interfaces";
import type { TtsAudioChunk } from "./types";

// (No flushMicrotasks in this suite — events are sync
//  in 5.2 mode; the ITTS-driven async LLM-token path is
//  exercised in the 5.1 ConversationManager.test.ts.)

// ---- Reuse the same fakes from ConversationManager.test.ts.
// (If we needed to share the fakes across files, we'd
// extract them to a `fakes.ts` module; the duplication is
// acceptable for now because the fakes are small and the
// imports are stable.)

class FakeAnimation implements IConversationAnimation {
  states: string[] = [];
  hints: string[] = [];
  mouthActivity: boolean[] = [];
  setRendererState(s: string): void {
    this.states.push(s);
  }
  hintIdleState(n: string): void {
    this.hints.push(n);
  }
  setMouthActivity(a: boolean): void {
    this.mouthActivity.push(a);
  }
}

class FakeBubble implements IConversationBubble {
  partial: string[] = [];
  streaming: string[] = [];
  freezes = 0;
  hides = 0;
  showPartial(t: string): void {
    this.partial.push(t);
  }
  showStreaming(t: string): void {
    this.streaming.push(t);
  }
  freeze(): void {
    this.freezes += 1;
  }
  hide(): void {
    this.hides += 1;
  }
}

class FakeWakeWord implements IWakeWord {
  started = 0;
  stopped = 0;
  phrase = "hey assistant";
  async start(): Promise<void> {
    this.started += 1;
  }
  async stop(): Promise<void> {
    this.stopped += 1;
  }
  setPhrase(p: string): void {
    this.phrase = p;
  }
}

class FakeSTT implements ISpeechRecognizer {
  started: number[] = [];
  stopped = 0;
  async start(generation: number): Promise<void> {
    this.started.push(generation);
  }
  async stop(): Promise<void> {
    this.stopped += 1;
  }
}

class FakeAudio implements IAudioPlayer {
  sessions = 0;
  enqueued: TtsAudioChunk[] = [];
  interrupts = 0;
  muted: boolean[] = [];
  startSession(): void {
    this.sessions += 1;
  }
  enqueue(c: TtsAudioChunk): void {
    this.enqueued.push(c);
  }
  interrupt(): void {
    this.interrupts += 1;
  }
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  whenDrained(): Promise<void> {
    return Promise.resolve();
  }
  setMuted(m: boolean): void {
    this.muted.push(m);
  }
}

class FakeTelemetry implements IConversationTelemetry {
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  recordEvent(_e: { type: string }): void {
    /* no-op */
  }
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  recordError(_m: string, _r: boolean): void {
    /* no-op */
  }
}

interface Harness {
  manager: ConversationManager;
  animation: FakeAnimation;
  bubble: FakeBubble;
  audio: FakeAudio;
}

function buildHarness(): Harness {
  const animation = new FakeAnimation();
  const bubble = new FakeBubble();
  const audio = new FakeAudio();
  const manager = new ConversationManager({
    config: {
      wakePhrase: "hey assistant",
      silenceTimeoutMs: 50,
      // Long thinking cap so the 5.2 tests don't race the
      // cap. The 5.1 tests use vi.advanceTimersByTime for
      // timer-driven transitions; the 5.2 tests are
      // event-driven and don't depend on the cap.
      thinkingCapMs: 30_000,
      bubbleMaxChars: 96,
      ttsTimeoutMs: 1_000,
      personalityHints: ["calm"],
      debugOverlay: false,
    },
    animation,
    bubble,
    telemetry: new FakeTelemetry(),
    wakeWord: new FakeWakeWord(),
    speechRecognizer: new FakeSTT(),
    // No llm, no tts — 5.2 mode. The brain drives TTS
    // and the manager receives audio chunks via
    // onTtsStart / onTtsAudio / onTtsEnd.
    audioPlayer: audio,
  });
  return { manager, animation, bubble, audio };
}

// ---- Tests ------------------------------------------------------------

describe("ConversationManager — TTS pipeline (5.2 entry points)", () => {
  it("onTtsStart transitions to Speaking and starts an audio session", async () => {
    const h = buildHarness();
    await h.manager.start();
    // We must be in a state where Speaking is reachable.
    // Easiest: simulate the prior turn (wake → final → thinking).
    h.manager.onWakeWord("hey assistant", 0.9);
    h.manager.onFinalTranscript({
      text: "hi",
      utteranceId: "u1",
      isFinal: true,
      receivedAt: 0,
    });
    expect(h.manager.state).toBe("Thinking");
    h.manager.onTtsStart("af_heart", 24000, 1);
    expect(h.manager.state).toBe("Speaking");
    // The audio player received a new session.
    expect(h.audio.sessions).toBe(1);
    // The renderer received a "speaking" state.
    expect(h.animation.states).toContain("speaking");
    // The mouth activity flag was set.
    expect(h.animation.mouthActivity).toContain(true);
  });

  it("onTtsAudio enqueues PCM chunks to the audio player", async () => {
    const h = buildHarness();
    await h.manager.start();
    h.manager.onWakeWord("hey assistant", 0.9);
    h.manager.onFinalTranscript({
      text: "hi",
      utteranceId: "u1",
      isFinal: true,
      receivedAt: 0,
    });
    h.manager.onTtsStart("af_heart", 24000, 1);
    const samples = new Float32Array([0, 0.5, 0, -0.5, 0]);
    h.manager.onTtsAudio(samples, 24000, false);
    h.manager.onTtsAudio(new Float32Array([0, 0.25]), 24000, true);
    expect(h.audio.enqueued.length).toBe(2);
    expect(h.audio.enqueued[0]!.sampleRateHz).toBe(24000);
    expect(h.audio.enqueued[0]!.samples.length).toBe(5);
    expect(h.audio.enqueued[1]!.samples.length).toBe(2);
  });

  it("onTtsAudio forwards the per-~20 ms viseme stream for lip sync", async () => {
    const h = buildHarness();
    await h.manager.start();
    h.manager.onWakeWord("hey assistant", 0.9);
    h.manager.onFinalTranscript({
      text: "hi",
      utteranceId: "u1",
      isFinal: true,
      receivedAt: 0,
    });
    h.manager.onTtsStart("af_heart", 24000, 1);
    const samples = new Float32Array(480);
    const visemes = [1, 4, 3, 2, 0, 5, 5, 1, 4, 3];
    h.manager.onTtsAudio(samples, 24000, true, visemes);
    expect(h.audio.enqueued[0]!.visemes).toEqual(visemes);
  });

  it("onTtsEnd returns to Idle", async () => {
    const h = buildHarness();
    await h.manager.start();
    h.manager.onWakeWord("hey assistant", 0.9);
    h.manager.onFinalTranscript({
      text: "hi",
      utteranceId: "u1",
      isFinal: true,
      receivedAt: 0,
    });
    h.manager.onTtsStart("af_heart", 24000, 1);
    expect(h.manager.state).toBe("Speaking");
    h.manager.onTtsEnd(false);
    expect(h.manager.state).toBe("Idle");
  });

  it("onTtsEnd(cancelled=true) also returns to Idle (no extra state)", async () => {
    const h = buildHarness();
    await h.manager.start();
    h.manager.onWakeWord("hey assistant", 0.9);
    h.manager.onFinalTranscript({
      text: "hi",
      utteranceId: "u1",
      isFinal: true,
      receivedAt: 0,
    });
    h.manager.onTtsStart("af_heart", 24000, 1);
    h.manager.onTtsEnd(true);
    expect(h.manager.state).toBe("Idle");
  });

  it("onTtsStart ignored when not in a turn (avoids spurious Speaking)", async () => {
    const h = buildHarness();
    await h.manager.start();
    // Idle, no turn active. A stray tts_start event from
    // the brain (e.g. a duplicate) should NOT flip the
    // avatar into Speaking.
    h.manager.onTtsStart("af_heart", 24000, 1);
    expect(h.manager.state).toBe("Idle");
    expect(h.audio.sessions).toBe(0);
  });

  it("onTtsAudio ignored when not Speaking", async () => {
    const h = buildHarness();
    await h.manager.start();
    // Idle — no audio session.
    h.manager.onTtsAudio(new Float32Array([0, 0.5]), 24000, false);
    expect(h.audio.enqueued.length).toBe(0);
  });
});

describe("ConversationManager — VAD-driven barge-in (5.2)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });
  it("VAD speech during Speaking does NOT interrupt (echo protection)", async () => {
    // ADR-037: passive capture has no AEC, so during our own playback the mic
    // hears our TTS as "speech" — a VAD barge-in on that echo would cut the
    // response short. The assistant must keep speaking to completion.
    const h = buildHarness();
    await h.manager.start();
    h.manager.onWakeWord("hey assistant", 0.9);
    h.manager.onFinalTranscript({
      text: "hi",
      utteranceId: "u1",
      isFinal: true,
      receivedAt: 0,
    });
    h.manager.onTtsStart("af_heart", 24000, 1);
    h.manager.onTtsAudio(new Float32Array([0]), 24000, false);
    expect(h.manager.state).toBe("Speaking");
    h.manager.onVadSpeech();
    // Speaking stays Speaking; audio was NOT interrupted.
    expect(h.manager.state).toBe("Speaking");
    expect(h.audio.interrupts).toBe(0);
  });
  it("an explicit interrupt during Speaking still works (real barge-in)", async () => {
    const h = buildHarness();
    await h.manager.start();
    h.manager.onWakeWord("hey assistant", 0.9);
    h.manager.onFinalTranscript({
      text: "hi",
      utteranceId: "u1",
      isFinal: true,
      receivedAt: 0,
    });
    h.manager.onTtsStart("af_heart", 24000, 1);
    expect(h.manager.state).toBe("Speaking");
    // A real interrupt (manual key / confirmed user turn) still barges in.
    h.manager.interrupt("user_speech");
    expect(h.manager.state).toBe("Listening");
    expect(h.audio.interrupts).toBeGreaterThanOrEqual(1);
  });
  it("VAD speech during Listening refreshes the silence timer (no spurious transition)", async () => {
    const h = buildHarness();
    await h.manager.start();
    h.manager.onWakeWord("hey assistant", 0.9);
    h.manager.onPartialTranscript({
      text: "weather",
      utteranceId: "u1",
      isFinal: false,
      receivedAt: 0,
    });
    expect(h.manager.state).toBe("Listening");
    // Advance half the silence timeout.
    vi.advanceTimersByTime(25);
    // VAD says speech — refresh the silence timer.
    h.manager.onVadSpeech();
    // Advance past the original silence timeout; the
    // refresh should have pushed it further out.
    vi.advanceTimersByTime(40);
    // Still Listening; we haven't crossed the (refreshed) timeout.
    expect(h.manager.state).toBe("Listening");
    // Advance past the refreshed timeout.
    vi.advanceTimersByTime(40);
    expect(h.manager.state).toBe("Thinking");
  });
  it("VAD speech in Idle is a no-op", async () => {
    const h = buildHarness();
    await h.manager.start();
    h.manager.onVadSpeech();
    expect(h.manager.state).toBe("Idle");
  });
});

// ---- Self-speech suppression (ADR-031) --------------------------------
// The mic hears the assistant's own TTS (passive capture, no echo
// cancellation). After the assistant speaks, the echo is still being
// transcribed by the bridge for ~1-3 s; without a suppression window the
// assistant auto-wakes on that echo and re-responds forever (the "friend"
// loop). These tests pin the window.

describe("ConversationManager — self-speech suppression (ADR-031)", () => {
  function speakTurn(h: Harness): void {
    h.manager.onWakeWord("hey assistant", 0.9);
    h.manager.onFinalTranscript({
      text: "tell me a story",
      utteranceId: "u1",
      isFinal: true,
      receivedAt: 0,
    });
    h.manager.onTtsStart("af_heart", 24000, 1);
    h.manager.onTtsEnd(false);
    expect(h.manager.state).toBe("Idle");
  }

  it("does not auto-wake or open a turn on the echo right after TTS ends", async () => {
    const h = buildHarness();
    const now = vi.spyOn(performance, "now").mockReturnValue(1000);
    await h.manager.start();
    speakTurn(h);
    // Echo VAD fires the moment we go Idle — must NOT auto-wake.
    h.manager.onVadSpeech();
    expect(h.manager.state).toBe("Idle");
    // The echo's STT final (our own words) must not open a new turn.
    h.manager.onFinalTranscript({
      text: "Of course, friend.",
      utteranceId: "u2",
      isFinal: true,
      receivedAt: 0,
    });
    expect(h.manager.state).toBe("Idle");
    now.mockRestore();
  });

  it("resumes normal continuous-conversation auto-wake after the window", async () => {
    const h = buildHarness();
    const now = vi.spyOn(performance, "now").mockReturnValue(1000);
    await h.manager.start();
    speakTurn(h);
    // After the suppression window (3 s) a real user utterance wakes us.
    now.mockReturnValue(5000);
    h.manager.onVadSpeech();
    expect(h.manager.state).toBe("Listening");
    now.mockRestore();
  });

  it("a barge-in clears the suppression so the user's follow-up is heard", async () => {
    const h = buildHarness();
    const now = vi.spyOn(performance, "now").mockReturnValue(1000);
    await h.manager.start();
    h.manager.onWakeWord("hey assistant", 0.9);
    h.manager.onFinalTranscript({
      text: "tell me a story",
      utteranceId: "u1",
      isFinal: true,
      receivedAt: 0,
    });
    h.manager.onTtsStart("af_heart", 24000, 1);
    expect(h.manager.state).toBe("Speaking");
    // A REAL interruption (not VAD echo) — explicit barge-in while we speak.
    h.manager.interrupt("user_speech");
    expect(h.manager.state).toBe("Listening");
    // Suppression was cleared: the user's transcript is accepted.
    h.manager.onFinalTranscript({
      text: "stop, I changed my mind",
      utteranceId: "u2",
      isFinal: true,
      receivedAt: 0,
    });
    expect(h.manager.state).toBe("Thinking");
    now.mockRestore();
  });
});
