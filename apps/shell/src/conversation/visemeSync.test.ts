/**
 * Viseme-driven lip sync tests (Phase 5.5).
 *
 * Covers:
 *   - the ARKit viseme → VRM mouth-key mapping,
 *   - the WebAudioPlayer scheduling one viseme callback per ~20 ms in
 *     sync with playback, and clearing them on interrupt.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mouthKeyForViseme } from "../companion/controllers/AvatarController";
import { WebAudioPlayer } from "./adapters";
import type { TtsAudioChunk } from "./types";

describe("mouthKeyForViseme — viseme → VRM mouth key", () => {
  it("maps ARKit viseme indices to the VRM mouth expressions", () => {
    expect(mouthKeyForViseme(0)).toBeNull();
    expect(mouthKeyForViseme(1)).toBe("mouth_aa");
    expect(mouthKeyForViseme(2)).toBe("mouth_oh");
    expect(mouthKeyForViseme(3)).toBe("mouth_ou");
    expect(mouthKeyForViseme(4)).toBe("mouth_ee");
    expect(mouthKeyForViseme(5)).toBe("mouth_ih");
  });

  it("clamps out-of-range indices to closed", () => {
    expect(mouthKeyForViseme(99)).toBeNull();
    expect(mouthKeyForViseme(-3)).toBeNull();
    expect(mouthKeyForViseme(2.7)).toBe("mouth_oh");
  });
});

describe("WebAudioPlayer — phoneme-synced viseme scheduling", () => {
  const onViseme = vi.fn();

  beforeEach(() => {
    vi.useFakeTimers();
    onViseme.mockClear();
    // Minimal WebAudio surface for the player.
    class FakeAudioContext {
      state = "running";
      destination = {};
      resume = async () => {
        /* no-op */
      };
      createBuffer = () => ({ copyToChannel: vi.fn() });
      createBufferSource = () => ({
        buffer: null,
        onended: null,
        connect: vi.fn(),
        disconnect: vi.fn(),
        start: vi.fn(),
      });
      createGain = () => ({ gain: { value: 1 }, connect: vi.fn() });
    }
    vi.stubGlobal("window", {
      setTimeout,
      clearTimeout,
      AudioContext: FakeAudioContext,
    });
    vi.stubGlobal("AudioContext", FakeAudioContext);
    vi.stubGlobal("performance", { now: () => 1000 });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  function chunk(visemes: number[]): TtsAudioChunk {
    return {
      samples: new Float32Array(480),
      sampleRateHz: 24000,
      sentenceIndex: 0,
      visemes,
    };
  }

  it("fires one viseme callback per ~20 ms frame", () => {
    const player = new WebAudioPlayer({ onViseme });
    player.startSession();
    player.enqueue(chunk([1, 4, 3, 0, 2]));
    // 5 frames × 20 ms.
    vi.advanceTimersByTime(25);
    vi.advanceTimersByTime(20);
    vi.advanceTimersByTime(20);
    vi.advanceTimersByTime(20);
    vi.advanceTimersByTime(20);
    expect(onViseme).toHaveBeenCalledTimes(5);
    expect(onViseme.mock.calls.map((c) => c[0])).toEqual([1, 4, 3, 0, 2]);
  });

  it("does nothing when no visemes are attached (stub fallback)", () => {
    const player = new WebAudioPlayer({ onViseme });
    player.startSession();
    player.enqueue(chunk([]));
    vi.advanceTimersByTime(200);
    expect(onViseme).not.toHaveBeenCalled();
  });

  it("interrupt() clears pending viseme timers", () => {
    const player = new WebAudioPlayer({ onViseme });
    player.startSession();
    player.enqueue(chunk([1, 4, 3, 0, 2]));
    player.interrupt();
    vi.advanceTimersByTime(200);
    expect(onViseme).not.toHaveBeenCalled();
  });
});
