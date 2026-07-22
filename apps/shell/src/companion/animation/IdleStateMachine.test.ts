/**
 * IdleStateMachine — Phase 6 hold behaviour tests.
 *
 * The conversational hold is what keeps the avatar in a talking /
 * listening / thinking animation for the WHOLE utterance: while held,
 * the state machine must NOT expire the state on its duration (idle
 * never takes over mid-sentence). releaseHold() returns the machine to
 * normal weighted-random idle ticking.
 */
import { describe, expect, it } from "vitest";
import { IdleStateMachine } from "./IdleStateMachine";
import type { IdleStateMachineConfig } from "../types";

const CONFIG: IdleStateMachineConfig = {
  initialState: "relaxed",
  defaultCrossfadeSec: 0.6,
  states: [
    { name: "relaxed", clips: ["animations/cool.vrma"], durationSec: [1, 1], weight: 0.5, fadeInSec: 0.3, fadeOutSec: 0.3 },
    { name: "look_around", clips: ["animations/energetic.vrma"], durationSec: [1, 1], weight: 0.3, fadeInSec: 0.3, fadeOutSec: 0.3 },
    { name: "talking_relaxed", clips: ["animations/talking_relaxed.vrma"], durationSec: [1, 1], weight: 0, fadeInSec: 0.3, fadeOutSec: 0.3 },
    { name: "talking_happy", clips: ["animations/talking_happy.vrma"], durationSec: [1, 1], weight: 0, fadeInSec: 0.3, fadeOutSec: 0.3 },
    { name: "listening", clips: ["animations/listening.vrma"], durationSec: [1, 1], weight: 0, fadeInSec: 0.3, fadeOutSec: 0.3 },
  ],
};

function tickUntilTransition(sm: IdleStateMachine, start: number, end: number): string {
  let result = sm.tick(start);
  for (let t = start; t <= end; t += 0.1) {
    result = sm.tick(t);
    if (result.transitioned) return result.currentState.name;
  }
  return result.currentState.name;
}

describe("IdleStateMachine — hold", () => {
  it("holds a conversational state past its duration (no idle takeover)", () => {
    const sm = new IdleStateMachine(CONFIG);
    sm.tick(0); // anchor
    // Normal idle: a 1s duration state expires by ~2s.
    const natural = tickUntilTransition(sm, 0, 5);
    expect(natural).not.toBe("talking_relaxed");
    expect(natural).toMatch(/relaxed|look_around/);
  });

  it("stays in the talking state while held, even long past its duration", () => {
    const sm = new IdleStateMachine(CONFIG);
    sm.tick(0);
    sm.holdState("talking_relaxed");
    let last = "";
    for (let t = 0; t <= 30; t += 0.1) {
      const result = sm.tick(t);
      last = result.currentState.name;
      expect(result.currentState.name).toBe("talking_relaxed");
    }
    expect(last).toBe("talking_relaxed");
  });

  it("holds a different talking state when the hint changes mid-hold", () => {
    const sm = new IdleStateMachine(CONFIG);
    sm.tick(0);
    sm.holdState("talking_relaxed");
    sm.tick(1);
    sm.holdState("talking_happy");
    let sawHappy = false;
    for (let t = 1; t <= 5; t += 0.1) {
      const r = sm.tick(t);
      if (r.currentState.name === "talking_happy") sawHappy = true;
      expect(r.currentState.name).toMatch(/talking_/);
    }
    expect(sawHappy).toBe(true);
  });

  it("releases the hold and resumes idle ticking", () => {
    const sm = new IdleStateMachine(CONFIG);
    sm.tick(0);
    sm.holdState("talking_relaxed");
    sm.tick(1);
    expect(sm.isHeld()).toBe(true);
    sm.releaseHold();
    sm.hintNextState("relaxed");
    expect(sm.isHeld()).toBe(false);
    const r = sm.tick(1.2);
    expect(r.currentState.name).toBe("relaxed");
  });

  it("isHeld reflects the hold state", () => {
    const sm = new IdleStateMachine(CONFIG);
    expect(sm.isHeld()).toBe(false);
    sm.holdState("listening");
    expect(sm.isHeld()).toBe(true);
    sm.releaseHold();
    expect(sm.isHeld()).toBe(false);
  });

  it("holdState on an undeclared state is a no-op", () => {
    const sm = new IdleStateMachine(CONFIG);
    sm.holdState("does_not_exist");
    expect(sm.isHeld()).toBe(false);
  });
});
