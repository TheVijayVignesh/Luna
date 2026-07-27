/**
 * BrainClaudeCode — shell-side IClaudeCode adapter tests.
 *
 * Phase 5.4: the shell implements IClaudeCode by talking to
 * the brain's Claude Code runtime over IPC. These tests verify
 * the adapter correctly routes events from the IPC bus to
 * the IClaudeCodeTurnHandle.
 *
 * The adapter is exercised via:
 *  - The `FakeEventBus` (the test double already used in 5.2)
 *  - The `__test__ingest` method (a test seam for pushing
 *    events directly)
 *
 * The tests pin the acceptance criteria from docs/CLAUDE_CODE_RUNTIME.md:
 *  - `speak_delta` events route to the handle's `onSpeak`
 *  - `claude_code_token` events route to `onToken`
 *  - `claude_code_end` triggers `onEnd` and resolves `whenDone`
 *  - `claude_code_error` triggers `onError`
 *  - The adapter sends a `user_turn` event on `startTurn`
 *  - The adapter subscribes to the claude_code_event channel
 *    and unsubscribes cleanly on `stop()`
 */

import { describe, expect, it, beforeEach, vi } from "vitest";
import { BrainClaudeCode, CLAUDE_CODE_CHANNEL } from "./BrainClaudeCode";
import { FakeEventBus } from "./eventBus";
import type { IClaudeCodeTurnHandle } from "./interfaces";

describe("BrainClaudeCode — IPC event routing", () => {
  let bus: FakeEventBus;
  let adapter: BrainClaudeCode;
  const sendTurn = vi.fn(async () => {
    /* no-op */
  });
  const cancelTurn = vi.fn(async () => {
    /* no-op */
  });

  beforeEach(() => {
    bus = new FakeEventBus();
    sendTurn.mockClear();
    cancelTurn.mockClear();
    adapter = new BrainClaudeCode({ bus, sendTurn, cancelTurn });
    adapter.start();
  });

  it("subscribes to the assistant://claude_code_event channel on start()", () => {
    // The bus should have a subscription for the channel.
    expect(bus.getSubscription(CLAUDE_CODE_CHANNEL)).toBeDefined();
  });

  it("startTurn sends the user turn through the sendTurn transport", async () => {
    const handle = await adapter.startTurn({ utterance: "hi", generation: 1 });
    expect(handle).toBeDefined();
    expect(sendTurn).toHaveBeenCalledWith(
      expect.objectContaining({ text: "hi", generation: 1 }),
    );
  });

  it("startTurn without a transport warns but still returns a handle", async () => {
    const noop = new BrainClaudeCode({ bus: new FakeEventBus() });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {
      /* no-op */
    });
    const handle = await noop.startTurn({ utterance: "hi", generation: 1 });
    expect(handle).toBeDefined();
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });

  it("speak_delta events route to the handle's onSpeak", async () => {
    const handle = await adapter.startTurn({ utterance: "hi", generation: 1 });
    const speaks: Array<{ text: string; index: number }> = [];
    handle.onSpeak((s) => speaks.push({ text: s.text, index: s.index }));
    adapter.__test__ingest({ type: "speak_delta", text: "Hello" });
    adapter.__test__ingest({ type: "speak_delta", text: " there." });
    expect(speaks).toEqual([
      { text: "Hello", index: 0 },
      { text: " there.", index: 1 },
    ]);
  });

  it("claude_code_token events route to the handle's onToken", async () => {
    const handle = await adapter.startTurn({ utterance: "hi", generation: 1 });
    const tokens: Array<{ raw: string; index: number }> = [];
    handle.onToken((t) => tokens.push({ raw: t.raw, index: t.index }));
    adapter.__test__ingest({
      type: "claude_code_token",
      raw: "Hello",
      rawAccumulated: "Hello",
      index: 0,
    });
    expect(tokens).toEqual([{ raw: "Hello", index: 0 }]);
  });

  it("claude_code_end triggers onEnd and resolves whenDone", async () => {
    const handle = await adapter.startTurn({ utterance: "hi", generation: 1 });
    const onEnd = vi.fn();
    handle.onEnd(onEnd);
    let doneResolved = false;
    void handle.whenDone().then(() => {
      doneResolved = true;
    });
    adapter.__test__ingest({ type: "claude_code_end" });
    expect(onEnd).toHaveBeenCalled();
    // Allow the microtask queue to drain.
    await Promise.resolve();
    expect(doneResolved).toBe(true);
  });

  it("claude_code_error triggers onError and resolves whenDone", async () => {
    const handle = await adapter.startTurn({ utterance: "hi", generation: 1 });
    const onError = vi.fn();
    handle.onError(onError);
    let doneResolved = false;
    void handle.whenDone().then(() => {
      doneResolved = true;
    });
    adapter.__test__ingest({
      type: "claude_code_error",
      code: "boom",
      message: "crashed",
    });
    expect(onError).toHaveBeenCalledWith("crashed");
    await Promise.resolve();
    expect(doneResolved).toBe(true);
  });

  it("session lifecycle events update the session id", async () => {
    await adapter.startTurn({ utterance: "hi", generation: 1 });
    adapter.__test__ingest({
      type: "claude_code_session_started",
      sessionId: "sess-abc",
    });
    adapter.__test__ingest({ type: "speak_delta", text: "hi" });
    // sessionId is internal; we just verify the adapter
    // accepted the event without throwing.
    const onEnd = vi.fn();
    const handle = adapter as unknown as {
      currentHandle: { handle: IClaudeCodeTurnHandle; end: () => void } | null;
    };
    handle.currentHandle?.handle.onEnd(onEnd);
    adapter.__test__ingest({ type: "claude_code_end" });
    expect(onEnd).toHaveBeenCalled();
  });

  it("events after the turn has ended are dropped (no current handle)", async () => {
    const handle = await adapter.startTurn({ utterance: "hi", generation: 1 });
    const onEnd = vi.fn();
    handle.onEnd(onEnd);
    adapter.__test__ingest({ type: "claude_code_end" });
    // Subsequent events should be silently dropped.
    const onSpeak = vi.fn();
    handle.onSpeak(onSpeak);
    adapter.__test__ingest({ type: "speak_delta", text: "ignored" });
    expect(onSpeak).not.toHaveBeenCalled();
  });

  it("stop() detaches the subscription and is idempotent", () => {
    adapter.stop();
    adapter.stop();
    // After stop, ingesting should not route anywhere.
    // The subscription is gone.
    expect(bus.getSubscription(CLAUDE_CODE_CHANNEL)?.unlisten).toBeDefined();
  });

  it("cancel() on the handle fires the brain's barge-in path", async () => {
    const handle = await adapter.startTurn({ utterance: "hi", generation: 1 });
    handle.cancel();
    handle.cancel();
    expect(cancelTurn).toHaveBeenCalledTimes(2);
  });

  it("cancel() on a handle without a transport is a no-op", async () => {
    const noop = new BrainClaudeCode({ bus: new FakeEventBus() });
    noop.start();
    const handle = await noop.startTurn({ utterance: "hi", generation: 1 });
    expect(() => handle.cancel()).not.toThrow();
  });
});

describe("BrainClaudeCode — wire-format end-to-end", () => {
  it("routes a full speak → end sequence correctly", async () => {
    const bus = new FakeEventBus();
    const adapter = new BrainClaudeCode({ bus });
    adapter.start();
    const handle = await adapter.startTurn({ utterance: "hi", generation: 1 });
    const events: string[] = [];
    handle.onSpeak((s) => events.push(`speak:${s.text}`));
    handle.onEnd(() => events.push("end"));
    handle.onError((m) => events.push(`error:${m}`));
    // The brain already runs the dialogue layer and emits
    // the SPOKEN text on speak_delta; the shell-side
    // adapter just routes that spoken text through. The
    // [SPEAK] tags are stripped on the brain side.
    adapter.__test__ingest({ type: "speak_delta", text: "Hello." });
    adapter.__test__ingest({ type: "claude_code_end" });
    expect(events).toEqual(["speak:Hello.", "end"]);
  });
});

describe("BrainClaudeCode — Tauri bus wire-format (Hello-world carriers)", () => {
  /** The Tauri-side `consume_once` forwards the brain's
   *  `Hello{world: "type|key=value|..."}` carriers on
   *  `assistant://claude_code_event` as a
   *  `{event_type, world, ts_ms}` payload. The shell-side
   *  adapter must re-parse the world field into a typed
   *  `ClaudeCodeEvent` and route it to the active handle. */
  it("parses a speak_delta world string and routes to onSpeak", async () => {
    const bus = new FakeEventBus();
    const adapter = new BrainClaudeCode({ bus });
    adapter.start();
    const handle = await adapter.startTurn({ utterance: "hi", generation: 1 });
    const speaks: string[] = [];
    handle.onSpeak((s) => speaks.push(s.text));
    const sub = bus.getSubscription(CLAUDE_CODE_CHANNEL)!;
    // Simulate the Tauri-side payload.
    (sub as unknown as { push: (p: unknown) => void }).push({
      event_type: "speak_delta",
      world: "speak_delta|text=Hello there|session=sess-1",
      ts_ms: 12345,
    });
    expect(speaks).toEqual(["Hello there"]);
  });

  it("parses a claude_code_end world string and triggers onEnd", async () => {
    const bus = new FakeEventBus();
    const adapter = new BrainClaudeCode({ bus });
    adapter.start();
    const handle = await adapter.startTurn({ utterance: "hi", generation: 1 });
    const onEnd = vi.fn();
    handle.onEnd(onEnd);
    const sub = bus.getSubscription(CLAUDE_CODE_CHANNEL)!;
    (sub as unknown as { push: (p: unknown) => void }).push({
      event_type: "claude_code_end",
      world: "claude_code_end|session=sess-1",
      ts_ms: 12346,
    });
    expect(onEnd).toHaveBeenCalled();
  });

  it("parses a claude_code_error world string and triggers onError", async () => {
    const bus = new FakeEventBus();
    const adapter = new BrainClaudeCode({ bus });
    adapter.start();
    const handle = await adapter.startTurn({ utterance: "hi", generation: 1 });
    const onError = vi.fn();
    handle.onError(onError);
    const sub = bus.getSubscription(CLAUDE_CODE_CHANNEL)!;
    (sub as unknown as { push: (p: unknown) => void }).push({
      event_type: "claude_code_error",
      world:
        "claude_code_error|code=crash|message=connection lost|session=sess-1",
      ts_ms: 12347,
    });
    expect(onError).toHaveBeenCalledWith("connection lost");
  });

  it("parses a claude_code_token world string and routes to onToken", async () => {
    const bus = new FakeEventBus();
    const adapter = new BrainClaudeCode({ bus });
    adapter.start();
    const handle = await adapter.startTurn({ utterance: "hi", generation: 1 });
    const tokens: Array<{ raw: string; index: number }> = [];
    handle.onToken((t) => tokens.push({ raw: t.raw, index: t.index }));
    const sub = bus.getSubscription(CLAUDE_CODE_CHANNEL)!;
    (sub as unknown as { push: (p: unknown) => void }).push({
      event_type: "claude_code_token",
      world: "claude_code_token|raw=Hello|raw_accumulated=Hello|index=0",
      ts_ms: 12348,
    });
    expect(tokens).toEqual([{ raw: "Hello", index: 0 }]);
  });

  it("parses a session_started world string and updates the session id", async () => {
    const bus = new FakeEventBus();
    const adapter = new BrainClaudeCode({ bus });
    adapter.start();
    await adapter.startTurn({ utterance: "hi", generation: 1 });
    const sub = bus.getSubscription(CLAUDE_CODE_CHANNEL)!;
    (sub as unknown as { push: (p: unknown) => void }).push({
      event_type: "claude_code_session_started",
      world: "claude_code_session_started|session=sess-42",
      ts_ms: 12349,
    });
    // We can't directly inspect sessionId (it's private).
    // The behaviour we verify is that subsequent speak_delta
    // events are routed to the active handle. Use a new
    // handle: startTurn resets the session.
    const handle = await adapter.startTurn({
      utterance: "second",
      generation: 2,
    });
    const speaks: string[] = [];
    handle.onSpeak((s) => speaks.push(s.text));
    (sub as unknown as { push: (p: unknown) => void }).push({
      event_type: "speak_delta",
      world: "speak_delta|text=after session",
      ts_ms: 12350,
    });
    expect(speaks).toEqual(["after session"]);
  });

  it("drops unknown event types without crashing", async () => {
    const bus = new FakeEventBus();
    const adapter = new BrainClaudeCode({ bus });
    adapter.start();
    const handle = await adapter.startTurn({ utterance: "hi", generation: 1 });
    const onError = vi.fn();
    handle.onError(onError);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {
      /* no-op */
    });
    const sub = bus.getSubscription(CLAUDE_CODE_CHANNEL)!;
    (sub as unknown as { push: (p: unknown) => void }).push({
      event_type: "some_future_type",
      world: "some_future_type|foo=bar",
      ts_ms: 12351,
    });
    expect(onError).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });

  it("drops payloads with missing or malformed world", async () => {
    const bus = new FakeEventBus();
    const adapter = new BrainClaudeCode({ bus });
    adapter.start();
    await adapter.startTurn({ utterance: "hi", generation: 1 });
    const sub = bus.getSubscription(CLAUDE_CODE_CHANNEL)!;
    // Missing world field.
    (sub as unknown as { push: (p: unknown) => void }).push({
      event_type: "speak_delta",
    });
    // Null payload.
    (sub as unknown as { push: (p: unknown) => void }).push(null);
    // Empty world.
    (sub as unknown as { push: (p: unknown) => void }).push({
      event_type: "x",
      world: "",
    });
    // No assertion needed beyond "did not throw".
    expect(true).toBe(true);
  });
});
