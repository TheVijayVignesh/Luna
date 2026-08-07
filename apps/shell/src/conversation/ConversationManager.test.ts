/**
 * ConversationManager — integration tests.
 *
 * Stubs the wake word, STT, LLM, TTS, and audio subsystems.
 * The animation + bubble adapters are in-memory spies that
 * record every call. These tests pin the orchestrator's
 * behaviour so a refactor can't silently break the visible
 * loop.
 *
 * Phase 5.1 scope:
 *   - wake → WakeDetected → Listening
 *   - partial transcript updates the bubble + arms silence timer
 *   - final transcript → Thinking → opens LLM
 *   - LLM first token → Speaking, sentence chunks → TTS
 *   - interrupt cancels LLM + TTS + audio + bubble
 *   - event bus receives every state change + every event
 *   - generation counter is consistent with the FSM
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ConversationManager } from "./ConversationManager";
import type {
  IAudioPlayer,
  IConversationAnimation,
  IConversationBubble,
  IConversationTelemetry,
  IClaudeCode,
  IClaudeCodeTurnHandle,
  ITTS,
  ITTSHandle,
  IWakeWord,
  ISpeechRecognizer,
} from "./interfaces";
import type {
  TtsAudioChunk,
  TtsSentence,
  ClaudeCodeToken,
  SpokenToken,
} from "./types";

// ---- Test fakes --------------------------------------------------------

/** Animation spy. Records every setRendererState + hintIdleState call. */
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

/** Bubble spy. */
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

/** Wake word stub. Records start/stop/setPhrase. */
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

/** STT stub. Records start/stop. */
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

/** Claude Code turn handle. Lets the test push raw
 *  tokens, spoken tokens, end, or error. */
class FakeClaudeCodeHandle implements IClaudeCodeTurnHandle {
  tokenHandlers: Array<(t: ClaudeCodeToken) => void> = [];
  speakHandlers: Array<(s: SpokenToken) => void> = [];
  endHandlers: Array<() => void> = [];
  errorHandlers: Array<(m: string) => void> = [];
  cancelled = 0;
  doneResolvers: Array<() => void> = [];
  onToken(h: (t: ClaudeCodeToken) => void): void {
    this.tokenHandlers.push(h);
  }
  onSpeak(h: (s: SpokenToken) => void): void {
    this.speakHandlers.push(h);
  }
  onEnd(h: () => void): void {
    this.endHandlers.push(h);
  }
  onError(h: (m: string) => void): void {
    this.errorHandlers.push(h);
  }
  cancel(): void {
    this.cancelled += 1;
  }
  whenDone(): Promise<void> {
    return new Promise<void>((r) => this.doneResolvers.push(r));
  }
  pushRawToken(raw: string, rawAccumulated: string, index: number): void {
    for (const h of this.tokenHandlers) h({ raw, rawAccumulated, index });
  }
  pushSpoken(text: string, spokenAccumulated: string, index: number): void {
    for (const h of this.speakHandlers) h({ text, spokenAccumulated, index });
  }
  end(): void {
    for (const h of this.endHandlers) h();
    for (const r of this.doneResolvers) r();
  }
  error(m: string): void {
    for (const h of this.errorHandlers) h(m);
    for (const r of this.doneResolvers) r();
  }
}

/** LLM stub. Returns a fresh handle per turn. */
class FakeClaudeCode implements IClaudeCode {
  handles: FakeClaudeCodeHandle[] = [];
  utterances: string[] = [];
  generations: number[] = [];
  async startTurn(opts: {
    utterance: string;
    generation: number;
  }): Promise<IClaudeCodeTurnHandle> {
    this.utterances.push(opts.utterance);
    this.generations.push(opts.generation);
    const h = new FakeClaudeCodeHandle();
    this.handles.push(h);
    return h;
  }
}

/** TTS handle stub. */
class FakeTtsHandle implements ITTSHandle {
  enqueued: TtsSentence[] = [];
  audioHandlers: Array<(c: TtsAudioChunk) => void> = [];
  endHandlers: Array<() => void> = [];
  errorHandlers: Array<(m: string) => void> = [];
  cancelled = 0;
  enqueue(s: TtsSentence): void {
    this.enqueued.push(s);
  }
  cancel(): void {
    this.cancelled += 1;
  }
  whenDone(): Promise<void> {
    return Promise.resolve();
  }
  onAudio(h: (c: TtsAudioChunk) => void): void {
    this.audioHandlers.push(h);
  }
  onEnd(h: () => void): void {
    this.endHandlers.push(h);
  }
  onError(h: (m: string) => void): void {
    this.errorHandlers.push(h);
  }
  pushAudio(
    samples: Float32Array,
    sampleRateHz: number,
    sentenceIndex: number,
  ): void {
    for (const h of this.audioHandlers)
      h({ samples, sampleRateHz, sentenceIndex });
  }
  end(): void {
    for (const h of this.endHandlers) h();
  }
  error(m: string): void {
    for (const h of this.errorHandlers) h(m);
  }
}

/** TTS stub. */
class FakeTTS implements ITTS {
  handles: FakeTtsHandle[] = [];
  async startSession(): Promise<ITTSHandle> {
    const h = new FakeTtsHandle();
    this.handles.push(h);
    return h;
  }
}

/** Audio player spy. */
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
  whenDrained(): Promise<void> {
    return Promise.resolve();
  }
  setMuted(m: boolean): void {
    this.muted.push(m);
  }
}

/** Telemetry spy. */
class FakeTelemetry implements IConversationTelemetry {
  events: Array<{ type: string }> = [];
  errors: Array<{ message: string; recoverable: boolean }> = [];
  recordEvent(e: { type: string }): void {
    this.events.push({ type: e.type });
  }
  recordError(m: string, r: boolean): void {
    this.errors.push({ message: m, recoverable: r });
  }
}

// ---- Test harness -----------------------------------------------------

/** Flush pending microtasks. The ConversationManager wires
 *  some async adapters (LLM, TTS) through promises; tests
 *  need to wait for those promises to settle before reading
 *  the handles. Using `await new Promise(setTimeout)` is
 *  a robust way to flush both microtasks and any
 *  Promise.resolve() chains. */
async function flushMicrotasks(): Promise<void> {
  await new Promise<void>((r) => setTimeout(r, 0));
  await new Promise<void>((r) => setTimeout(r, 0));
}

interface Harness {
  manager: ConversationManager;
  animation: FakeAnimation;
  bubble: FakeBubble;
  wake: FakeWakeWord;
  stt: FakeSTT;
  claudeCode: FakeClaudeCode;
  tts: FakeTTS;
  audio: FakeAudio;
  telemetry: FakeTelemetry;
  events: Array<{ type: string; payload: unknown }>;
}

function buildHarness(): Harness {
  const animation = new FakeAnimation();
  const bubble = new FakeBubble();
  const wake = new FakeWakeWord();
  const stt = new FakeSTT();
  const claudeCode = new FakeClaudeCode();
  const tts = new FakeTTS();
  const audio = new FakeAudio();
  const telemetry = new FakeTelemetry();
  const events: Array<{ type: string; payload: unknown }> = [];
  const manager = new ConversationManager({
    config: {
      wakePhrase: "hey assistant",
      silenceTimeoutMs: 50, // tighten for tests
      thinkingCapMs: 200,
      bubbleMaxChars: 96,
      ttsTimeoutMs: 1_000,
      personalityHints: ["calm"],
      debugOverlay: false,
    },
    animation,
    bubble,
    telemetry,
    wakeWord: wake,
    speechRecognizer: stt,
    claudeCode,
    tts,
    audioPlayer: audio,
  });
  manager.subscribe((ev) => events.push({ type: ev.type, payload: ev }));
  return {
    manager,
    animation,
    bubble,
    wake,
    stt,
    claudeCode,
    tts,
    audio,
    telemetry,
    events,
  };
}

// ---- Tests ------------------------------------------------------------

describe("ConversationManager — boot", () => {
  it("starts the wake word on start()", async () => {
    const h = buildHarness();
    await h.manager.start();
    expect(h.wake.started).toBe(1);
  });
  it("is in Idle after start()", async () => {
    const h = buildHarness();
    await h.manager.start();
    expect(h.manager.state).toBe("Idle");
  });
  it("stops the wake word on stop()", async () => {
    const h = buildHarness();
    await h.manager.start();
    await h.manager.stop();
    expect(h.wake.stopped).toBeGreaterThanOrEqual(1);
  });
});

describe("ConversationManager — wake word → Listening", () => {
  it("transitions Idle → WakeDetected → Listening on wake", async () => {
    const h = buildHarness();
    await h.manager.start();
    h.manager.onWakeWord("hey assistant", 0.9);
    expect(h.manager.state).toBe("Listening");
    // The animation should have been pushed Idle → listening.
    expect(h.animation.states).toContain("listening");
    // The idle hint should have been 'listening'.
    expect(h.animation.hints).toContain("listening");
    // A wake_detected event should be on the bus.
    expect(h.events.some((e) => e.type === "wake_detected")).toBe(true);
  });
  it("starts the STT on entering Listening", async () => {
    const h = buildHarness();
    await h.manager.start();
    h.manager.onWakeWord("hey assistant", 0.9);
    expect(h.stt.started.length).toBe(1);
    expect(h.stt.started[0]).toBe(h.manager.generation);
  });
  it("ignores wake when not Idle/Sleeping", async () => {
    const h = buildHarness();
    await h.manager.start();
    h.manager.onWakeWord("hey assistant", 0.9);
    expect(h.manager.state).toBe("Listening");
    // A second wake while Listening should be ignored.
    h.manager.onWakeWord("hey assistant", 0.9);
    // Still Listening; no second STT start.
    expect(h.stt.started.length).toBe(1);
  });
});

describe("ConversationManager — partial transcripts", () => {
  it("forwards partials to the bubble", async () => {
    const h = buildHarness();
    await h.manager.start();
    h.manager.onWakeWord("hey assistant", 0.9);
    h.manager.onPartialTranscript({
      text: "hello",
      utteranceId: "u1",
      isFinal: false,
      receivedAt: 0,
    });
    // The manager passes the raw partial text to the bubble
    // interface. The SpeechBubbleAdapter (the production
    // implementation) is responsible for adding the trailing
    // ellipsis; the fake in this test records the raw value
    // because the adapter is a layer above the interface.
    expect(h.bubble.partial).toContain("hello");
    // A partial transcript event should be on the bus.
    expect(h.events.some((e) => e.type === "transcript_partial")).toBe(true);
  });
  it("ignores partials that arrive in the wrong state", async () => {
    const h = buildHarness();
    await h.manager.start();
    // No wake — still Idle.
    h.manager.onPartialTranscript({
      text: "hi",
      utteranceId: "u1",
      isFinal: false,
      receivedAt: 0,
    });
    expect(h.bubble.partial).toEqual([]);
  });
});

describe("ConversationManager — final transcript → Thinking → LLM", () => {
  it("transitions Listening → Thinking and opens an LLM turn", async () => {
    const h = buildHarness();
    await h.manager.start();
    h.manager.onWakeWord("hey assistant", 0.9);
    h.manager.onFinalTranscript({
      text: "what's the weather",
      utteranceId: "u1",
      isFinal: true,
      receivedAt: 0,
    });
    expect(h.manager.state).toBe("Thinking");
    // LLM should have been opened with the utterance.
    // The FakeClaudeCode.startTurn is async; flush the microtask
    // so the handle is wired up before we read .handles[0].
    await flushMicrotasks();
    expect(h.claudeCode.handles.length).toBe(1);
    expect(h.claudeCode.utterances).toEqual(["what's the weather"]);
  });
  it("on LLM first token, transitions to Speaking", async () => {
    const h = buildHarness();
    await h.manager.start();
    h.manager.onWakeWord("hey assistant", 0.9);
    h.manager.onFinalTranscript({
      text: "hi",
      utteranceId: "u1",
      isFinal: true,
      receivedAt: 0,
    });
    await flushMicrotasks();
    const handle = h.claudeCode.handles[0]!;
    handle.pushSpoken("Hello", "Hello", 0);
    expect(h.manager.state).toBe("Speaking");
  });
  it("flushes a complete sentence to TTS on a sentence terminator", async () => {
    const h = buildHarness();
    await h.manager.start();
    h.manager.onWakeWord("hey assistant", 0.9);
    h.manager.onFinalTranscript({
      text: "hi",
      utteranceId: "u1",
      isFinal: true,
      receivedAt: 0,
    });
    await flushMicrotasks();
    const handle = h.claudeCode.handles[0]!;
    handle.pushSpoken("Hello there.", "Hello there.", 0);
    // The TTS session is opened inside the LLM-token
    // handler; flush the TTS promise too.
    await flushMicrotasks();
    expect(h.tts.handles.length).toBe(1);
    expect(h.tts.handles[0]!.enqueued.length).toBe(1);
    expect(h.tts.handles[0]!.enqueued[0]!.text).toBe("Hello there.");
  });
  it("keeps an incomplete sentence in the buffer until the next terminator", async () => {
    const h = buildHarness();
    await h.manager.start();
    h.manager.onWakeWord("hey assistant", 0.9);
    h.manager.onFinalTranscript({
      text: "hi",
      utteranceId: "u1",
      isFinal: true,
      receivedAt: 0,
    });
    await flushMicrotasks();
    const handle = h.claudeCode.handles[0]!;
    handle.pushSpoken("Hello ", "Hello ", 0);
    expect(h.tts.handles.length).toBe(0);
    handle.pushSpoken("world.", "world.", 1);
    await flushMicrotasks();
    expect(h.tts.handles.length).toBe(1);
    expect(h.tts.handles[0]!.enqueued[0]!.text).toBe("Hello world.");
  });
});

describe("ConversationManager — TTS audio pipeline", () => {
  it("forwards TTS audio chunks to the audio player", async () => {
    const h = buildHarness();
    await h.manager.start();
    h.manager.onWakeWord("hey assistant", 0.9);
    h.manager.onFinalTranscript({
      text: "hi",
      utteranceId: "u1",
      isFinal: true,
      receivedAt: 0,
    });
    await flushMicrotasks();
    const llmHandle = h.claudeCode.handles[0]!;
    llmHandle.pushSpoken("Hi.", "Hi.", 0);
    await flushMicrotasks();
    const ttsHandle = h.tts.handles[0]!;
    ttsHandle.pushAudio(new Float32Array([0, 0.5, 0]), 24000, 0);
    expect(h.audio.enqueued.length).toBe(1);
    expect(h.audio.enqueued[0]!.sampleRateHz).toBe(24000);
  });
  it("returns to Idle when TTS ends", async () => {
    const h = buildHarness();
    await h.manager.start();
    h.manager.onWakeWord("hey assistant", 0.9);
    h.manager.onFinalTranscript({
      text: "hi",
      utteranceId: "u1",
      isFinal: true,
      receivedAt: 0,
    });
    await flushMicrotasks();
    const llmHandle = h.claudeCode.handles[0]!;
    llmHandle.pushSpoken("Hi.", "Hi.", 0);
    await flushMicrotasks();
    llmHandle.end();
    const ttsHandle = h.tts.handles[0]!;
    ttsHandle.pushAudio(new Float32Array([0]), 24000, 0);
    ttsHandle.end();
    expect(h.manager.state).toBe("Idle");
  });
});

describe("ConversationManager — barge-in / interrupt", () => {
  it("interrupt during Speaking cancels LLM + TTS + audio + transitions to Listening", async () => {
    const h = buildHarness();
    await h.manager.start();
    h.manager.onWakeWord("hey assistant", 0.9);
    h.manager.onFinalTranscript({
      text: "hi",
      utteranceId: "u1",
      isFinal: true,
      receivedAt: 0,
    });
    await flushMicrotasks();
    const llmHandle = h.claudeCode.handles[0]!;
    llmHandle.pushSpoken("Hi.", "Hi.", 0);
    await flushMicrotasks();
    const ttsHandle = h.tts.handles[0]!;
    ttsHandle.pushAudio(new Float32Array([0]), 24000, 0);
    expect(h.manager.state).toBe("Speaking");
    h.manager.interrupt("user_speech");
    // LLM + TTS handles were cancelled.
    expect(llmHandle.cancelled).toBe(1);
    expect(ttsHandle.cancelled).toBe(1);
    // Audio was interrupted.
    expect(h.audio.interrupts).toBe(1);
    // State hopped Speaking → Interrupted → Listening.
    expect(h.manager.state).toBe("Listening");
  });
  it("interrupt is a no-op when in Idle or Listening", async () => {
    const h = buildHarness();
    await h.manager.start();
    h.manager.interrupt("user_speech");
    expect(h.manager.state).toBe("Idle");
    // No state_changed event fired.
    const stateChanges = h.events.filter((e) => e.type === "state_changed");
    expect(stateChanges.length).toBe(0);
  });
});

describe("ConversationManager — cancellation / stale events", () => {
  it("drops a partial transcript from a previous turn (stale generation)", async () => {
    const h = buildHarness();
    await h.manager.start();
    h.manager.onWakeWord("hey assistant", 0.9);
    const gen1 = h.manager.generation;
    h.manager.onFinalTranscript({
      text: "hi",
      utteranceId: "u1",
      isFinal: true,
      receivedAt: 0,
    });
    await flushMicrotasks();
    h.manager.interrupt("user_speech");
    // After the interrupt + restart we are in a new turn.
    expect(h.manager.generation).toBeGreaterThan(gen1);
    // A late partial from the first turn (generation gen1) should be ignored.
    h.manager.onPartialTranscript({
      text: "stale",
      utteranceId: "u1",
      isFinal: false,
      receivedAt: 0,
      generation: gen1,
    });
    expect(h.bubble.partial.filter((p) => p.includes("stale")).length).toBe(0);
  });
});

describe("ConversationManager — silence timeout", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });
  it("on silence, transitions Listening → Thinking (with the current partial)", async () => {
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
    // Advance past the silence timeout (50 ms in the test config).
    vi.advanceTimersByTime(60);
    expect(h.manager.state).toBe("Thinking");
    // The buffered partial should have been sent to the LLM.
    expect(h.claudeCode.utterances).toContain("weather");
  });
  it("on silence with an empty buffer, returns to Idle", async () => {
    const h = buildHarness();
    await h.manager.start();
    h.manager.onWakeWord("hey assistant", 0.9);
    vi.advanceTimersByTime(60);
    expect(h.manager.state).toBe("Idle");
  });
});

describe("ConversationManager — error paths", () => {
  it("LLM error → Error state", async () => {
    const h = buildHarness();
    await h.manager.start();
    h.manager.onWakeWord("hey assistant", 0.9);
    h.manager.onFinalTranscript({
      text: "hi",
      utteranceId: "u1",
      isFinal: true,
      receivedAt: 0,
    });
    await flushMicrotasks();
    const llmHandle = h.claudeCode.handles[0]!;
    llmHandle.error("claudeCode exploded");
    expect(h.manager.state).toBe("Error");
    expect(
      h.telemetry.errors.some((e) => e.message === "claudeCode exploded"),
    ).toBe(true);
  });
  it("TTS error → Error state", async () => {
    const h = buildHarness();
    await h.manager.start();
    h.manager.onWakeWord("hey assistant", 0.9);
    h.manager.onFinalTranscript({
      text: "hi",
      utteranceId: "u1",
      isFinal: true,
      receivedAt: 0,
    });
    await flushMicrotasks();
    const llmHandle = h.claudeCode.handles[0]!;
    llmHandle.pushSpoken("Hi.", "Hi.", 0);
    await flushMicrotasks();
    const ttsHandle = h.tts.handles[0]!;
    ttsHandle.error("tts exploded");
    expect(h.manager.state).toBe("Error");
  });
});

describe("ConversationManager — mute + sleep + disconnect", () => {
  it("setMuted(true) hops to Muted and mutes the audio player", async () => {
    const h = buildHarness();
    await h.manager.start();
    h.manager.setMuted(true);
    expect(h.manager.state).toBe("Muted");
    expect(h.audio.muted).toContain(true);
  });
  it("setSleeping(true) stops the wake word and hops to Sleeping", async () => {
    const h = buildHarness();
    await h.manager.start();
    const before = h.wake.stopped;
    await h.manager.setSleeping(true);
    expect(h.manager.state).toBe("Sleeping");
    expect(h.wake.stopped).toBeGreaterThan(before);
  });
  it("setConnected(false) hops to Disconnected", async () => {
    const h = buildHarness();
    await h.manager.start();
    h.manager.setConnected(false);
    expect(h.manager.state).toBe("Disconnected");
  });
});

describe("ConversationManager — sentence segmentation", () => {
  // The segmenter is internal; we exercise it through the
  // public LLM-token handler so the test reflects the real
  // path. The bug we're guarding against: an early
  // implementation did `sentences.pop()` and treated the
  // last sentence as the buffer remainder, which meant a
  // single complete sentence was NEVER enqueued. The
  // production code now uses a two-field return shape
  // ({ complete, remainder }) and the LLM token handler
  // iterates `complete` only.
  it("enqueues a single complete sentence (no terminator confusion)", async () => {
    const h = buildHarness();
    await h.manager.start();
    h.manager.onWakeWord("hey assistant", 0.9);
    h.manager.onFinalTranscript({
      text: "hi",
      utteranceId: "u1",
      isFinal: true,
      receivedAt: 0,
    });
    await flushMicrotasks();
    const handle = h.claudeCode.handles[0]!;
    handle.pushSpoken("Hello there.", "Hello there.", 0);
    await flushMicrotasks();
    expect(h.tts.handles.length).toBe(1);
    expect(h.tts.handles[0]!.enqueued.length).toBe(1);
    expect(h.tts.handles[0]!.enqueued[0]!.text).toBe("Hello there.");
  });
  it("enqueues multiple sentences in order, keeps the trailing partial in the buffer", async () => {
    const h = buildHarness();
    await h.manager.start();
    h.manager.onWakeWord("hey assistant", 0.9);
    h.manager.onFinalTranscript({
      text: "hi",
      utteranceId: "u1",
      isFinal: true,
      receivedAt: 0,
    });
    await flushMicrotasks();
    const handle = h.claudeCode.handles[0]!;
    // Two complete sentences followed by an incomplete one.
    handle.pushSpoken("First. Second. And ", "First. Second. And ", 0);
    await flushMicrotasks();
    expect(h.tts.handles[0]!.enqueued.length).toBe(2);
    expect(h.tts.handles[0]!.enqueued[0]!.text).toBe("First.");
    expect(h.tts.handles[0]!.enqueued[1]!.text).toBe("Second.");
    // The trailing partial is buffered; the next token
    // continues from there.
    handle.pushSpoken("third.", "third.", 1);
    await flushMicrotasks();
    expect(h.tts.handles[0]!.enqueued.length).toBe(3);
    expect(h.tts.handles[0]!.enqueued[2]!.text).toBe("And third.");
  });
  it("handles exclamation and question marks", async () => {
    const h = buildHarness();
    await h.manager.start();
    h.manager.onWakeWord("hey assistant", 0.9);
    h.manager.onFinalTranscript({
      text: "hi",
      utteranceId: "u1",
      isFinal: true,
      receivedAt: 0,
    });
    await flushMicrotasks();
    const handle = h.claudeCode.handles[0]!;
    handle.pushSpoken("Wow! Are you sure?", "Wow! Are you sure?", 0);
    await flushMicrotasks();
    expect(h.tts.handles[0]!.enqueued.length).toBe(2);
    expect(h.tts.handles[0]!.enqueued[0]!.text).toBe("Wow!");
    expect(h.tts.handles[0]!.enqueued[1]!.text).toBe("Are you sure?");
  });
});

describe("ConversationManager — event bus", () => {
  it("emits a state_changed event for every transition", async () => {
    const h = buildHarness();
    await h.manager.start();
    h.manager.onWakeWord("hey assistant", 0.9);
    const stateChanges = h.events.filter((e) => e.type === "state_changed");
    // Idle → WakeDetected → Listening (both transitions
    // are sync; the test does not need to flush).
    expect(stateChanges.length).toBe(2);
  });
  it("an illegal manual transition is logged but does not crash", async () => {
    const h = buildHarness();
    await h.manager.start();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {
      /* no-op */
    });
    // Idle → Speaking is illegal.
    h.manager.forceTransition("Speaking", "manual");
    expect(h.manager.state).toBe("Idle");
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });
});

describe("ConversationManager — dispose", () => {
  it("cancels everything and detaches listeners", async () => {
    const h = buildHarness();
    await h.manager.start();
    h.manager.onWakeWord("hey assistant", 0.9);
    h.manager.onFinalTranscript({
      text: "hi",
      utteranceId: "u1",
      isFinal: true,
      receivedAt: 0,
    });
    await flushMicrotasks();
    const llmHandle = h.claudeCode.handles[0]!;
    llmHandle.pushSpoken("Hi.", "Hi.", 0);
    await flushMicrotasks();
    h.manager.dispose();
    expect(llmHandle.cancelled).toBe(1);
  });
});

describe("ConversationManager — late-bound claudeCode injection (Phase 5.4)", () => {
  it("manager constructed without claudeCode opens no turns", async () => {
    // Build a manager without a claudeCode dep. The FSM
    // should advance to Thinking (no LLM in 5.2/5.3
    // brain-driven mode either) but no turn should open.
    const animation = new FakeAnimation();
    const bubble = new FakeBubble();
    const wake = new FakeWakeWord();
    const stt = new FakeSTT();
    const tts = new FakeTTS();
    const audio = new FakeAudio();
    const manager = new ConversationManager({
      config: { wakePhrase: "hey assistant" },
      animation,
      bubble,
      wakeWord: wake,
      speechRecognizer: stt,
      tts,
      audioPlayer: audio,
    });
    await manager.start();
    manager.onWakeWord("hey assistant", 0.9);
    manager.onFinalTranscript({
      text: "hi",
      utteranceId: "u1",
      isFinal: true,
      receivedAt: 0,
    });
    await flushMicrotasks();
    expect(manager.state).toBe("Thinking");
    // No claudeCode was wired, so no turn opened.
    // The brain-driven path (onTtsStart) is the only way
    // to advance past Thinking in this mode.
    expect(tts.handles).toHaveLength(0);
  });

  it("__test__setClaudeCode wires the late-bound adapter", async () => {
    const animation = new FakeAnimation();
    const bubble = new FakeBubble();
    const wake = new FakeWakeWord();
    const stt = new FakeSTT();
    const tts = new FakeTTS();
    const audio = new FakeAudio();
    const manager = new ConversationManager({
      config: { wakePhrase: "hey assistant" },
      animation,
      bubble,
      wakeWord: wake,
      speechRecognizer: stt,
      tts,
      audioPlayer: audio,
    });
    await manager.start();
    // Construct the late-bound IClaudeCode AFTER the
    // manager is built. App.tsx wires it once the Tauri
    // bus resolves.
    const late = new FakeClaudeCode();
    (
      manager as unknown as {
        __test__setClaudeCode: (cc: FakeClaudeCode) => void;
      }
    ).__test__setClaudeCode(late);
    manager.onWakeWord("hey assistant", 0.9);
    manager.onFinalTranscript({
      text: "hi",
      utteranceId: "u1",
      isFinal: true,
      receivedAt: 0,
    });
    await flushMicrotasks();
    // The manager should have opened a turn on the
    // late-bound adapter.
    expect(late.utterances).toEqual(["hi"]);
    expect(late.handles).toHaveLength(1);
  });

  it("__test__setClaudeCode is idempotent (last call wins)", async () => {
    const animation = new FakeAnimation();
    const bubble = new FakeBubble();
    const wake = new FakeWakeWord();
    const stt = new FakeSTT();
    const manager = new ConversationManager({
      config: { wakePhrase: "hey assistant" },
      animation,
      bubble,
      wakeWord: wake,
      speechRecognizer: stt,
    });
    await manager.start();
    const first = new FakeClaudeCode();
    const second = new FakeClaudeCode();
    (
      manager as unknown as {
        __test__setClaudeCode: (cc: FakeClaudeCode) => void;
      }
    ).__test__setClaudeCode(first);
    (
      manager as unknown as {
        __test__setClaudeCode: (cc: FakeClaudeCode) => void;
      }
    ).__test__setClaudeCode(second);
    manager.onWakeWord("hey assistant", 0.9);
    manager.onFinalTranscript({
      text: "hi",
      utteranceId: "u1",
      isFinal: true,
      receivedAt: 0,
    });
    await flushMicrotasks();
    expect(first.handles).toHaveLength(0);
    expect(second.handles).toHaveLength(1);
  });
});

describe("ConversationManager — continuous conversation session (Phase 6)", () => {
  /** Run one full turn: wake → final → TTS → Idle. */
  async function runTurn(h: Harness, utterance: string): Promise<void> {
    h.manager.onWakeWord("hey assistant", 0.9);
    h.manager.onFinalTranscript({
      text: utterance,
      utteranceId: "u1",
      isFinal: true,
      receivedAt: 0,
    });
    await flushMicrotasks();
    // Push the turn through TTS to return to Idle.
    h.manager.onTtsStart("af_heart", 24_000, h.manager.generation);
    h.manager.onTtsAudio(new Float32Array([0.1]), 24_000, true);
    h.manager.onTtsEnd(false);
  }

  it("VAD speech in Idle does NOT auto-wake without an active session", async () => {
    const h = buildHarness();
    await h.manager.start();
    h.manager.onVadSpeech();
    expect(h.manager.state).toBe("Idle");
  });

  it("VAD speech in Idle auto-wakes when a session is active (after the self-speech window)", async () => {
    const h = buildHarness();
    const now = vi.spyOn(performance, "now").mockReturnValue(1000);
    await h.manager.start();
    // First turn establishes the session (wake phrase required).
    await runTurn(h, "hello");
    expect(h.manager.state).toBe("Idle");
    // ADR-031: immediately after our own TTS the mic hears our echo — VAD
    // must NOT auto-wake on our own voice.
    h.manager.onVadSpeech();
    expect(h.manager.state).toBe("Idle");
    // After the suppression window a real user utterance auto-wakes.
    now.mockReturnValue(5000);
    h.manager.onVadSpeech();
    expect(h.manager.state).toBe("Listening");
    now.mockRestore();
  });

  it("session expiry returns the manager to Idle and requires wake again", async () => {
    const h = buildHarness();
    await h.manager.start();
    await runTurn(h, "hello");
    expect(h.manager.state).toBe("Idle");
    // Expire the session via the exposed session manager.
    const session = (h.manager as unknown as { session: { expire(): void } })
      .session;
    session.expire();
    expect(h.manager.state).toBe("Idle");
    // After expiry, VAD speech does NOT auto-wake.
    h.manager.onVadSpeech();
    expect(h.manager.state).toBe("Idle");
    // The wake phrase is required again.
    h.manager.onWakeWord("hey assistant", 0.9);
    expect(h.manager.state).toBe("Listening");
  });
});

describe("ConversationManager — conversational polish (Phase 7)", () => {
  it("VAD speech during Thinking barge-ins back to Listening (interruption while reasoning)", async () => {
    const h = buildHarness();
    await h.manager.start();
    h.manager.onWakeWord("hey assistant", 0.9);
    h.manager.onFinalTranscript({
      text: "explain black holes",
      utteranceId: "u1",
      isFinal: true,
      receivedAt: 0,
    });
    await flushMicrotasks();
    // The assistant is still reasoning (no token yet).
    expect(h.manager.state).toBe("Thinking");
    // The user starts talking — this must cancel the turn, not be ignored.
    h.manager.onVadSpeech();
    expect(h.manager.state).toBe("Listening");
    expect(h.claudeCode.handles[0]!.cancelled).toBe(1);
    expect(h.audio.interrupts).toBe(1);
  });

  it("does NOT barge-in on our own TTS echo while Speaking (full response plays out)", async () => {
    // ADR-037: passive capture has no AEC, so the mic hears our own speech.
    // VAD "speech" during our own playback must NOT cut the response short.
    const h = buildHarness();
    await h.manager.start();
    h.manager.onWakeWord("hey assistant", 0.9);
    h.manager.onFinalTranscript({ text: "tell me a story", utteranceId: "u1", isFinal: true, receivedAt: 0 });
    await flushMicrotasks();
    h.claudeCode.handles[0]!.pushSpoken("Once upon a time...", "Once upon a time...", 0);
    // Brain-driven TTS start marks the self-speech window (inSelfSpeech=true).
    h.manager.onTtsStart("af_heart", 24_000, h.manager.generation);
    expect(h.manager.state).toBe("Speaking");
    // The mic hears our own TTS — VAD fires. This is an echo, not the user.
    h.manager.onVadSpeech();
    // The assistant keeps speaking; the turn is NOT interrupted.
    expect(h.manager.state).toBe("Speaking");
    expect(h.claudeCode.handles[0]!.cancelled).toBe(0);
    expect(h.audio.interrupts).toBe(0);
  });

  it("VAD barge-in works again once the self-speech window closes", async () => {
    const h = buildHarness();
    await h.manager.start();
    h.manager.onWakeWord("hey assistant", 0.9);
    h.manager.onFinalTranscript({ text: "tell me a story", utteranceId: "u1", isFinal: true, receivedAt: 0 });
    await flushMicrotasks();
    h.claudeCode.handles[0]!.pushSpoken("Once upon a time...", "Once upon a time...", 0);
    h.manager.onTtsStart("af_heart", 24_000, h.manager.generation);
    expect(h.manager.state).toBe("Speaking");
    // TTS ends: back to Idle, self-speech suppression window opens (3 s).
    const now = vi.spyOn(performance, "now").mockReturnValue(1000);
    h.manager.onTtsEnd(false);
    expect(h.manager.state).toBe("Idle");
    // Inside the suppression window → the VAD is our own echo → no auto-wake.
    h.manager.onVadSpeech();
    expect(h.manager.state).toBe("Idle");
    // After the window (suppressUntil = 1000 + 3000), real speech auto-wakes
    // because the conversation session is still active.
    now.mockReturnValue(5000);
    h.manager.onVadSpeech();
    expect(h.manager.state).toBe("Listening");
    now.mockRestore();
  });

  it("resets the accumulated spoken text when a new Listening begins", async () => {
    const h = buildHarness();
    await h.manager.start();
    h.manager.onWakeWord("hey assistant", 0.9);
    h.manager.onFinalTranscript({ text: "hi", utteranceId: "u1", isFinal: true, receivedAt: 0 });
    await flushMicrotasks();
    h.claudeCode.handles[0]!.pushSpoken("First reply.", "First reply.", 0);
    expect(h.bubble.streaming.at(-1)).toContain("First reply.");
    // Interrupt and begin a fresh turn.
    h.manager.interrupt("user_speech");
    h.manager.onFinalTranscript({ text: "next question", utteranceId: "u2", isFinal: true, receivedAt: 0 });
    await flushMicrotasks();
    // The new turn's spoken text must not accumulate the old turn's text.
    h.claudeCode.handles[1]!.pushSpoken("Second reply.", "Second reply.", 0);
    expect(h.bubble.streaming.at(-1)).toBe("Second reply.");
    expect(h.bubble.streaming.at(-1)).not.toContain("First reply.");
  });

  it("drops sentences queued while a TTS session was opening when interrupted", async () => {
    // A TTS stub whose session takes a beat to open, so a sentence can be
    // queued (pending) and then the turn interrupted before the session
    // resolves.
    let resolveSession: ((h: ITTSHandle) => void) | null = null;
    const ttsHandles: ITTSHandle[] = [];
    const tts: ITTS = {
      startSession(): Promise<ITTSHandle> {
        return new Promise<ITTSHandle>((resolve) => {
          resolveSession = resolve;
        });
      },
    };
    const animation = new FakeAnimation();
    const bubble = new FakeBubble();
    const wake = new FakeWakeWord();
    const stt = new FakeSTT();
    const claudeCode = new FakeClaudeCode();
    const audio = new FakeAudio();
    const manager = new ConversationManager({
      config: {
        wakePhrase: "hey assistant",
        silenceTimeoutMs: 50,
        thinkingCapMs: 200,
        bubbleMaxChars: 96,
        ttsTimeoutMs: 1_000,
        personalityHints: ["calm"],
        debugOverlay: false,
      },
      animation,
      bubble,
      wakeWord: wake,
      speechRecognizer: stt,
      claudeCode,
      tts,
      audioPlayer: audio,
    });
    await manager.start();
    manager.onWakeWord("hey assistant", 0.9);
    manager.onFinalTranscript({ text: "hi", utteranceId: "u1", isFinal: true, receivedAt: 0 });
    await flushMicrotasks();
    // Emit a complete sentence → enqueued while the TTS session is opening.
    claudeCode.handles[0]!.pushSpoken("Hello.", "Hello.", 0);
    await flushMicrotasks();
    expect(ttsHandles.length).toBe(0);
    // Interrupt before the session resolves.
    manager.interrupt("user_speech");
    // The session finally resolves after the interrupt.
    const lateHandle = new FakeTtsHandle();
    resolveSession!(lateHandle);
    await flushMicrotasks();
    // The old sentence must NOT have been drained into the late session.
    expect(lateHandle.enqueued.length).toBe(0);
    expect(audio.enqueued.length).toBe(0);
  });
});
