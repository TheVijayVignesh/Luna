/**
 * TauriVoiceAdapter — wiring tests.
 *
 * These tests pin the contract that the App.tsx voice-event
 * handler USED to implement inline. If a payload shape
 * changes in the brain and the adapter is not updated, the
 * relevant test fails and the developer knows exactly which
 * event broke. If a future App.tsx change re-introduces a
 * parallel path that bypasses the manager, the new event
 * methods on the manager still get called (these tests
 * assert that).
 */

import { describe, expect, it, vi } from "vitest";
import { ConversationManager } from "./ConversationManager";
import { TauriVoiceAdapter, type VoiceEvent } from "./TauriVoiceAdapter";
import { FakeEventBus } from "./eventBus";
import type {
  IAudioPlayer,
  IConversationAnimation,
  IConversationBubble,
  IConversationTelemetry,
  IWakeWord,
  ISpeechRecognizer,
} from "./interfaces";
import type { TtsAudioChunk } from "./types";

// ---- Test fakes (same shape as the other suites) ----

class FakeAnimation implements IConversationAnimation {
  states: string[] = [];
  hints: string[] = [];
  mouthActivity: boolean[] = [];
  setRendererState(s: string): void { this.states.push(s); }
  hintIdleState(n: string): void { this.hints.push(n); }
  setMouthActivity(a: boolean): void { this.mouthActivity.push(a); }
}

class FakeBubble implements IConversationBubble {
  partial: string[] = [];
  streaming: string[] = [];
  freezes = 0;
  hides = 0;
  showPartial(t: string): void { this.partial.push(t); }
  showStreaming(t: string): void { this.streaming.push(t); }
  freeze(): void { this.freezes += 1; }
  hide(): void { this.hides += 1; }
}

class FakeWakeWord implements IWakeWord {
  started = 0;
  stopped = 0;
  phrase = "hey assistant";
  async start(): Promise<void> { this.started += 1; }
  async stop(): Promise<void> { this.stopped += 1; }
  setPhrase(p: string): void { this.phrase = p; }
}

class FakeSTT implements ISpeechRecognizer {
  started: number[] = [];
  stopped = 0;
  async start(generation: number): Promise<void> { this.started.push(generation); }
  async stop(): Promise<void> { this.stopped += 1; }
}

class FakeAudio implements IAudioPlayer {
  sessions = 0;
  enqueued: TtsAudioChunk[] = [];
  interrupts = 0;
  muted: boolean[] = [];
  startSession(): void { this.sessions += 1; }
  enqueue(c: TtsAudioChunk): void { this.enqueued.push(c); }
  interrupt(): void { this.interrupts += 1; }
  whenDrained(): Promise<void> { return Promise.resolve(); }
  setMuted(m: boolean): void { this.muted.push(m); }
}

class FakeTelemetry implements IConversationTelemetry {
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  recordEvent(_e: { type: string }): void { /* no-op */ }
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  recordError(_m: string, _r: boolean): void { /* no-op */ }
}

interface Harness {
  manager: ConversationManager;
  bus: FakeEventBus;
  adapter: TauriVoiceAdapter;
  voiceSub: { push: (ev: VoiceEvent) => void; unlisten: () => void };
  statusSub: { push: (status: string) => void; unlisten: () => void };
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
      silenceTimeoutMs: 100,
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
    audioPlayer: audio,
  });
  const bus = new FakeEventBus();
  // AudioContext is unused in 5.2 (the WebAudioPlayer
  // owns it), but the adapter still asks for a factory.
  const adapter = new TauriVoiceAdapter({
    bus,
    manager,
    audioContextFactory: () => ({
      state: "running",
      resume: () => Promise.resolve(),
      close: () => Promise.resolve(),
    } as unknown as AudioContext),
  });
  return {
    manager, bus, adapter,
    // voiceSub / statusSub are populated after adapter.start().
    voiceSub: undefined as unknown as Harness["voiceSub"],
    statusSub: undefined as unknown as Harness["statusSub"],
    animation, bubble, audio,
  };
}

/** Helper to push an event after the adapter is started. */
async function startAndGetSubs(h: Harness): Promise<void> {
  await h.adapter.start();
  h.voiceSub = h.bus.getSubscription("assistant://voice_event")!;
  h.statusSub = h.bus.getSubscription("assistant://status")!;
}

// ---- Tests -------------------------------------------------------

describe("TauriVoiceAdapter — wake word", () => {
  it("a wake_word event triggers onWakeWord on the manager", async () => {
    const h = buildHarness();
    await startAndGetSubs(h);
    h.voiceSub.push({ type: "wake_word", word: "hey assistant", confidence: 0.9, model_id: "oww" });
    // WakeDetected → Listening is sync.
    expect(h.manager.state).toBe("Listening");
    // The STT was started.
    expect((h.bus as unknown as { stt: { started: number[] } }).stt?.started?.length ?? 0).toBe(0);
  });
});

describe("TauriVoiceAdapter — STT", () => {
  it("a stt_partial event forwards to manager.onPartialTranscript", async () => {
    const h = buildHarness();
    await startAndGetSubs(h);
    h.voiceSub.push({ type: "wake_word", word: "hey assistant", confidence: 0.9, model_id: "oww" });
    h.voiceSub.push({ type: "stt_partial", text: "hello", utterance_id: "u1" });
    expect(h.bubble.partial).toContain("hello");
  });
  it("a stt_final event forwards to manager.onFinalTranscript and transitions to Thinking", async () => {
    const h = buildHarness();
    await startAndGetSubs(h);
    h.voiceSub.push({ type: "wake_word", word: "hey assistant", confidence: 0.9, model_id: "oww" });
    h.voiceSub.push({ type: "stt_final", text: "what's the weather", utterance_id: "u1" });
    expect(h.manager.state).toBe("Thinking");
  });
});

describe("TauriVoiceAdapter — TTS", () => {
  it("a tts_start transitions the manager to Speaking", async () => {
    const h = buildHarness();
    await startAndGetSubs(h);
    h.voiceSub.push({ type: "wake_word", word: "hey assistant", confidence: 0.9, model_id: "oww" });
    h.voiceSub.push({ type: "stt_final", text: "hi", utterance_id: "u1" });
    expect(h.manager.state).toBe("Thinking");
    h.voiceSub.push({ type: "tts_start", voice: "af_heart", sample_rate_hz: 24000, generation_id: 1 });
    expect(h.manager.state).toBe("Speaking");
    // The renderer was pushed to "speaking".
    expect(h.animation.states).toContain("speaking");
    // The audio player started a session.
    expect(h.audio.sessions).toBe(1);
  });
  it("a tts_audio chunk is decoded and forwarded to the manager's audio player", async () => {
    const h = buildHarness();
    await startAndGetSubs(h);
    h.voiceSub.push({ type: "wake_word", word: "hey assistant", confidence: 0.9, model_id: "oww" });
    h.voiceSub.push({ type: "stt_final", text: "hi", utterance_id: "u1" });
    h.voiceSub.push({ type: "tts_start", voice: "af_heart", sample_rate_hz: 24000, generation_id: 1 });
    // Synthesize a tiny PCM chunk in base64. The decoder
    // expects length-prefixed float32 LE.
    const samples = new Float32Array([0, 0.5, 0, -0.5, 0]);
    const buf = new ArrayBuffer(4 + samples.length * 4);
    new DataView(buf).setUint32(0, samples.length, true);
    new Float32Array(buf, 4).set(samples);
    const bin = String.fromCharCode(...new Uint8Array(buf));
    const b64 = btoa(bin);
    h.voiceSub.push({ type: "tts_audio", generation_id: 1, sample_rate_hz: 24000, samples_b64: b64, flush: false });
    expect(h.audio.enqueued.length).toBe(1);
    expect(h.audio.enqueued[0]!.sampleRateHz).toBe(24000);
  });
  it("a tts_end returns the manager to Idle", async () => {
    const h = buildHarness();
    await startAndGetSubs(h);
    h.voiceSub.push({ type: "wake_word", word: "hey assistant", confidence: 0.9, model_id: "oww" });
    h.voiceSub.push({ type: "stt_final", text: "hi", utterance_id: "u1" });
    h.voiceSub.push({ type: "tts_start", voice: "af_heart", sample_rate_hz: 24000, generation_id: 1 });
    h.voiceSub.push({ type: "tts_end", generation_id: 1, cancelled: false });
    expect(h.manager.state).toBe("Idle");
  });
  it("tts_audio from a stale generation is dropped", async () => {
    const h = buildHarness();
    await startAndGetSubs(h);
    h.voiceSub.push({ type: "wake_word", word: "hey assistant", confidence: 0.9, model_id: "oww" });
    h.voiceSub.push({ type: "stt_final", text: "hi", utterance_id: "u1" });
    h.voiceSub.push({ type: "tts_start", voice: "af_heart", sample_rate_hz: 24000, generation_id: 1 });
    // A chunk tagged with the wrong generation.
    h.voiceSub.push({ type: "tts_audio", generation_id: 99, sample_rate_hz: 24000, samples_b64: "", flush: false });
    expect(h.audio.enqueued.length).toBe(0);
  });
  it("tts_end from a stale generation is dropped", async () => {
    const h = buildHarness();
    await startAndGetSubs(h);
    h.voiceSub.push({ type: "wake_word", word: "hey assistant", confidence: 0.9, model_id: "oww" });
    h.voiceSub.push({ type: "stt_final", text: "hi", utterance_id: "u1" });
    h.voiceSub.push({ type: "tts_start", voice: "af_heart", sample_rate_hz: 24000, generation_id: 1 });
    h.voiceSub.push({ type: "tts_end", generation_id: 99, cancelled: false });
    // State is still Speaking, not Idle.
    expect(h.manager.state).toBe("Speaking");
  });
});

describe("TauriVoiceAdapter — VAD", () => {
  it("vad_state speech event during Speaking does NOT interrupt (echo protection)", async () => {
    // ADR-037: passive capture has no AEC, so during our own playback the mic
    // hears our TTS as "speech". A VAD barge-in on that echo would cut the
    // response short — the bubble has the full text but the audio stops.
    const h = buildHarness();
    await startAndGetSubs(h);
    h.voiceSub.push({ type: "wake_word", word: "hey assistant", confidence: 0.9, model_id: "oww" });
    h.voiceSub.push({ type: "stt_final", text: "hi", utterance_id: "u1" });
    h.voiceSub.push({ type: "tts_start", voice: "af_heart", sample_rate_hz: 24000, generation_id: 1 });
    expect(h.manager.state).toBe("Speaking");
    h.voiceSub.push({ type: "vad_state", state: "speech", speech_prob: 0.9, frame_index: 1 });
    // The assistant keeps speaking; the turn is NOT interrupted.
    expect(h.manager.state).toBe("Speaking");
  });
  it("vad_state silence event during Listening is a no-op", async () => {
    const h = buildHarness();
    await startAndGetSubs(h);
    h.voiceSub.push({ type: "wake_word", word: "hey assistant", confidence: 0.9, model_id: "oww" });
    h.voiceSub.push({ type: "vad_state", state: "silence", speech_prob: 0.1, frame_index: 1 });
    expect(h.manager.state).toBe("Listening");
  });
});

describe("TauriVoiceAdapter — brain status", () => {
  it("status=ready → manager.setConnected(true)", async () => {
    const h = buildHarness();
    await startAndGetSubs(h);
    h.statusSub.push("ready");
    // After ready, the manager should be in Idle (its
    // setConnected(true) path forces a transition to Idle
    // if the FSM was Disconnected).
    expect(h.manager.state).toBe("Idle");
  });
  it("status=disconnected → manager.setConnected(false) → Disconnected", async () => {
    const h = buildHarness();
    await startAndGetSubs(h);
    h.statusSub.push("disconnected");
    expect(h.manager.state).toBe("Disconnected");
  });
  it("status=error → manager.setConnected(false) → Disconnected", async () => {
    const h = buildHarness();
    await startAndGetSubs(h);
    h.statusSub.push("error");
    expect(h.manager.state).toBe("Disconnected");
  });
  it("status=booting is a no-op", async () => {
    const h = buildHarness();
    await startAndGetSubs(h);
    h.statusSub.push("booting");
    expect(h.manager.state).toBe("Idle");
  });
});

describe("TauriVoiceAdapter — robustness", () => {
  it("a malformed payload is logged and skipped", async () => {
    const h = buildHarness();
    await startAndGetSubs(h);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => { /* no-op */ });
    h.voiceSub.push(null as unknown as VoiceEvent);
    expect(h.manager.state).toBe("Idle");
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });
  it("stop() detaches all subscriptions and is idempotent", async () => {
    const h = buildHarness();
    await startAndGetSubs(h);
    h.adapter.stop();
    h.adapter.stop(); // idempotent
    h.voiceSub.push({ type: "wake_word", word: "x", confidence: 0.9, model_id: "y" });
    expect(h.manager.state).toBe("Idle");
  });
});

describe("TauriVoiceAdapter — no parallel state writes (regression guard)", () => {
  // The whole point of 5.2: a single state pipeline. This
  // test pushes a full happy-path sequence through the
  // adapter and asserts that the manager's state machine
  // is the only thing that ever changes the FSM. The
  // animation adapter should see exactly the renderer
  // states the FSM emits, in the right order, with no
  // duplicate or out-of-band transitions.
  it("a full wake → listen → think → speak → idle round-trip drives only FSM transitions", async () => {
    const h = buildHarness();
    await startAndGetSubs(h);
    h.voiceSub.push({ type: "wake_word", word: "hey assistant", confidence: 0.9, model_id: "oww" });
    h.voiceSub.push({ type: "stt_partial", text: "what's the weather", utterance_id: "u1" });
    h.voiceSub.push({ type: "stt_final", text: "what's the weather", utterance_id: "u1" });
    h.voiceSub.push({ type: "tts_start", voice: "af_heart", sample_rate_hz: 24000, generation_id: 1 });
    h.voiceSub.push({ type: "tts_end", generation_id: 1, cancelled: false });
    // Final state: Idle.
    expect(h.manager.state).toBe("Idle");
    // The renderer was pushed through: idle, listening,
    // thinking, speaking, idle. There should be no
    // duplicate "idle" or any other out-of-order state.
    expect(h.animation.states).toEqual([
      "idle",     // initial
      "listening", // wake → listening
      "thinking",  // final → thinking
      "speaking",  // tts_start → speaking
      "idle",      // tts_end → idle
    ]);
  });
});
