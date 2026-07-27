/**
 * TauriEventBus — production event-delivery tests.
 *
 * The production bus wraps `@tauri-apps/api/event.listen` and must
 * deliver payloads to a handler registered via the subscription's
 * `_attach` hook — the same contract TauriVoiceAdapter and
 * BrainClaudeCode rely on (and the FakeEventBus implements).
 * Regression: the production bus previously overwrote its internal
 * handler with a no-op, so neither the Tauri `listen` callback nor
 * `sub.push()` ever delivered a payload.
 */
import { describe, expect, it, vi } from "vitest";
import { TauriEventBus } from "./eventBus";

function makeBus() {
  // Capture the listener registered per event so the test can
  // simulate an incoming Tauri event.
  const listeners = new Map<string, (e: { payload: unknown }) => void>();
  const listen = vi.fn(
    (event: string, cb: (e: { payload: unknown }) => void) =>
      new Promise<() => void>((resolve) => {
        listeners.set(event, cb);
        resolve(() => listeners.delete(event));
      }),
  );
  return { bus: new TauriEventBus(listen as never), listeners };
}

describe("TauriEventBus — production delivery", () => {
  it("delivers an event payload to a handler registered via _attach", async () => {
    const { bus, listeners } = makeBus();
    const handler = vi.fn();
    const sub = bus.subscribe("assistant://voice_event");
    // Mirror the TauriVoiceAdapter/BrainClaudeCode wiring.
    (
      sub as unknown as {
        _attach?: (h: (p: unknown) => void) => void;
      }
    )._attach?.(handler);
    // The Tauri listen() promise resolves asynchronously.
    await Promise.resolve();
    expect(listeners.get("assistant://voice_event")).toBeDefined();
    const emit = listeners.get("assistant://voice_event")!;
    emit({ payload: { type: "wake_word", word: "hey assistant" } });
    expect(handler).toHaveBeenCalledWith({
      type: "wake_word",
      word: "hey assistant",
    });
    bus.dispose();
  });

  it("delivers via sub.push() once _attach has registered a handler", async () => {
    const { bus } = makeBus();
    const handler = vi.fn();
    const sub = bus.subscribe("assistant://voice_event");
    (
      sub as unknown as {
        _attach?: (h: (p: unknown) => void) => void;
      }
    )._attach?.(handler);
    await Promise.resolve();
    sub.push({ type: "stt_final", text: "hi" });
    expect(handler).toHaveBeenCalledWith({
      type: "stt_final",
      text: "hi",
    });
    bus.dispose();
  });

  it("unlisten() stops delivery through the Tauri listener", async () => {
    const { bus, listeners } = makeBus();
    const handler = vi.fn();
    const sub = bus.subscribe("assistant://voice_event");
    (
      sub as unknown as {
        _attach?: (h: (p: unknown) => void) => void;
      }
    )._attach?.(handler);
    await Promise.resolve();
    sub.unlisten();
    expect(listeners.get("assistant://voice_event")).toBeUndefined();
    bus.dispose();
  });
});
