/**
 * WebAudioPlayer regression tests.
 *
 * Regression (ADR-030): the player used to set `playing = false` whenever
 * the queue drained between chunks. The brain synthesises each sentence
 * separately, so chunks arrive with gaps (a chunk can land seconds after
 * the previous one finished). Once the queue drained mid-turn, `enqueue()`
 * dropped every subsequent chunk and the turn's speech cut out permanently
 * after the first short sentence — "parts of sentences are missing".
 *
 * The session must stay OPEN from `startSession()` until `interrupt()`; a
 * momentarily-empty queue is NOT a session boundary.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebAudioPlayer } from "./adapters";
import type { TtsAudioChunk } from "./types";

interface FakeSource {
  buffer: unknown;
  connect: ReturnType<typeof vi.fn>;
  disconnect: ReturnType<typeof vi.fn>;
  start: ReturnType<typeof vi.fn>;
  stop: ReturnType<typeof vi.fn>;
  onended: (() => void) | null;
}

function makeChunk(index: number): TtsAudioChunk {
  return {
    samples: new Float32Array(2400), // 0.1 s @ 24 kHz
    sampleRateHz: 24000,
    sentenceIndex: index,
    visemes: [],
  };
}

function makePlayer() {
  const sources: FakeSource[] = [];
  const started: number[] = [];
  const ctx = {
    destination: {},
    resume: vi.fn(async () => {}),
    createBuffer: vi.fn(
      (_channels: number, _length: number, _rate: number) => ({
        copyToChannel: vi.fn(),
      }),
    ),
    createGain: vi.fn(() => ({
      gain: { value: 1 },
      connect: vi.fn(),
      disconnect: vi.fn(),
    })),
    createBufferSource: vi.fn(() => {
      const s: FakeSource = {
        buffer: null,
        connect: vi.fn(),
        disconnect: vi.fn(),
        start: vi.fn(() => started.push(sources.length)),
        stop: vi.fn(),
        onended: null,
      };
      sources.push(s);
      return s;
    }),
  };
  (globalThis as { window?: unknown }).window = {
    AudioContext: vi.fn(() => ctx),
    webkitAudioContext: undefined,
    setTimeout: globalThis.setTimeout,
    clearTimeout: globalThis.clearTimeout,
  };
  const player = new WebAudioPlayer();
  return { player, sources, started };
}

describe("WebAudioPlayer streaming continuity", () => {
  afterEach(() => {
    delete (globalThis as { window?: unknown }).window;
  });

  it("plays queued chunks back-to-back in order", () => {
    const { player, sources } = makePlayer();
    player.startSession();
    player.enqueue(makeChunk(0));
    player.enqueue(makeChunk(1));
    // First chunk starts immediately; the second stays queued.
    expect(sources.length).toBe(1);
    sources[0]!.onended?.();
    expect(sources.length).toBe(2);
  });

  it("keeps the session open when the queue drains between chunks (regression)", () => {
    const { player, sources } = makePlayer();
    player.startSession();
    player.enqueue(makeChunk(0));
    expect(sources.length).toBe(1);
    // Chunk 0 finishes while chunk 1 is still synthesising → queue empty.
    sources[0]!.onended?.();
    // The next chunk arrives after a gap; it must NOT be dropped.
    player.enqueue(makeChunk(1));
    expect(sources.length).toBe(2);
  });

  it("drops chunks only after an explicit interrupt (barge-in / new turn)", () => {
    const { player, sources } = makePlayer();
    player.startSession();
    player.enqueue(makeChunk(0));
    expect(sources.length).toBe(1);
    player.interrupt();
    player.enqueue(makeChunk(1));
    // The interrupted session must not accept new chunks.
    expect(sources.length).toBe(1);
  });
});
