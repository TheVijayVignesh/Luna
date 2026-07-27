/**
 * Mapper tests — the two pure helpers that translate
 * ConversationState → renderer-visible state + idle hint.
 *
 * These are the boundary between the conversation domain
 * and the renderer's visual state. If either drifts, the
 * avatar's glow + animation will not match the conversation
 * state. Pinning them is cheap and catches refactor mistakes.
 */

import { describe, expect, it } from "vitest";
import {
  mapToIdleStateHint,
  mapToRendererState,
  type ConversationState,
} from "./types";
import type { CompanionState } from "../companion/types";

const ALL_STATES: ConversationState[] = [
  "Idle",
  "WakeDetected",
  "Listening",
  "Thinking",
  "Speaking",
  "Interrupted",
  "Muted",
  "Sleeping",
  "Error",
  "Disconnected",
  "ScreenUnderstanding",
  "ToolExecution",
  "Planning",
  "Coding",
];

describe("mapToRendererState", () => {
  it("Listening and Interrupted both map to renderer 'listening'", () => {
    // Both are "user is speaking" states. The renderer
    // doesn't need to know whether the user is mid-turn
    // or fresh.
    expect(mapToRendererState("Listening")).toBe<CompanionState>("listening");
    expect(mapToRendererState("Interrupted")).toBe<CompanionState>("listening");
  });
  it("Idle, WakeDetected, Muted, Sleeping, Disconnected all map to renderer 'idle'", () => {
    for (const s of ["Idle", "WakeDetected", "Muted", "Sleeping", "Disconnected"] as const) {
      expect(mapToRendererState(s)).toBe<CompanionState>("idle");
    }
  });
  it("Thinking → 'thinking'", () => {
    expect(mapToRendererState("Thinking")).toBe<CompanionState>("thinking");
  });
  it("Speaking → 'speaking'", () => {
    expect(mapToRendererState("Speaking")).toBe<CompanionState>("speaking");
  });
  it("Error → 'error'", () => {
    expect(mapToRendererState("Error")).toBe<CompanionState>("error");
  });
  it("every ConversationState has a renderer mapping", () => {
    // No ConversationState should throw or return undefined.
    for (const s of ALL_STATES) {
      const r = mapToRendererState(s);
      expect(r).toBeDefined();
      // The renderer state must be one of the 5 known values.
      expect(["idle", "listening", "thinking", "speaking", "error"]).toContain(r);
    }
  });
});

describe("mapToIdleStateHint", () => {
  it("Listening hints 'listening'", () => {
    expect(mapToIdleStateHint("Listening")).toBe("listening");
  });
  it("Thinking hints 'thinking'", () => {
    expect(mapToIdleStateHint("Thinking")).toBe("thinking");
  });
  it("Speaking hints 'talking_relaxed'", () => {
    expect(mapToIdleStateHint("Speaking")).toBe("talking_relaxed");
  });
  it("Interrupted hints 'listening' (same pool as Listening)", () => {
    expect(mapToIdleStateHint("Interrupted")).toBe("listening");
  });
  it("Muted, Sleeping, Disconnected hint 'relaxed'", () => {
    for (const s of ["Muted", "Sleeping", "Disconnected"] as const) {
      expect(mapToIdleStateHint(s)).toBe("relaxed");
    }
  });
  it("Idle, WakeDetected, Error return null (no hint)", () => {
    // The renderer keeps whatever idle clip is current —
    // the FSM only forces a hint when it needs to bias
    // toward a specific state.
    for (const s of ["Idle", "WakeDetected", "Error"] as const) {
      expect(mapToIdleStateHint(s)).toBeNull();
    }
  });
});
