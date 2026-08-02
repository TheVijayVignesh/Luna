/**
 * ConversationStateMachine — exhaustive transition tests.
 *
 * The FSM is the source of truth for what the companion can
 * do. This file pins every legal transition + asserts that
 * every illegal transition is rejected. If a future
 * subsystem asks for a transition we haven't planned, this
 * file will fail and the developer will see exactly which
 * transition is missing.
 */

import { describe, expect, it, vi } from "vitest";
import { ConversationStateMachine } from "./ConversationStateMachine";
import type { ConversationState } from "./types";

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
];

/** Per the spec / spec doc: the legal transition matrix.
 *  Anything not listed here MUST be rejected. */
const LEGAL: Array<[ConversationState, ConversationState]> = [
  // Idle is the entry state — the companion can wake up
  // (WakeDetected), start a turn (Listening), be muted,
  // sleep, error, or disconnect.
  ["Idle", "WakeDetected"],
  ["Idle", "Listening"],
  ["Idle", "Muted"],
  ["Idle", "Sleeping"],
  ["Idle", "Error"],
  ["Idle", "Disconnected"],
  // WakeDetected is a transient acknowledgement — it hops
  // to Listening (start a turn) or back to Idle (false
  // positive, user unsaid). Errors can fire from any state.
  ["WakeDetected", "Listening"],
  ["WakeDetected", "Idle"],
  ["WakeDetected", "Error"],
  // Listening is where the user is speaking. The user
  // finishes (Thinking), gets interrupted (Interrupted),
  // or abandons (Idle). The companion can be muted or
  // error out.
  ["Listening", "Thinking"],
  ["Listening", "Interrupted"],
  ["Listening", "Idle"],
  ["Listening", "Muted"],
  ["Listening", "Error"],
  ["Listening", "Disconnected"],
  // Thinking is brief — LLM streams or fails. The user can barge-in
  // while we're still reasoning (Interrupted), the LLM streams its
  // first token (Speaking), or we fall back to Idle (LLM error, no
  // input). Errors can fire from Thinking.
  ["Thinking", "Speaking"],
  ["Thinking", "Interrupted"],
  ["Thinking", "Idle"],
  ["Thinking", "Muted"],
  ["Thinking", "Error"],
  ["Thinking", "Disconnected"],
  // Speaking — the assistant is mid-response. Barge-in
  // (Interrupted) is the most important transition. Or
  // the response ends naturally and we return to Idle.
  ["Speaking", "Interrupted"],
  ["Speaking", "Idle"],
  ["Speaking", "Error"],
  ["Speaking", "Disconnected"],
  // Interrupted — immediate return to Listening. The
  // STT stream resumes.
  ["Interrupted", "Listening"],
  ["Interrupted", "Idle"],
  ["Interrupted", "Error"],
  ["Interrupted", "Disconnected"],
  // Muted — can be unmuted (Idle) or start a new turn
  // (Listening) without unmuting. Errors can fire.
  ["Muted", "Idle"],
  ["Muted", "Listening"],
  ["Muted", "Error"],
  ["Muted", "Disconnected"],
  // Sleeping — can be woken (Idle), wake-word fired
  // (WakeDetected / Listening). Errors can fire.
  ["Sleeping", "Idle"],
  ["Sleeping", "WakeDetected"],
  ["Sleeping", "Listening"],
  ["Sleeping", "Error"],
  ["Sleeping", "Disconnected"],
  // Error — can recover to Idle, or escalate to
  // Disconnected.
  ["Error", "Idle"],
  ["Error", "Disconnected"],
  // Disconnected — recovery only goes to Idle (which
  // re-arms the wake word) or Error (re-fail on
  // reconnect attempt).
  ["Disconnected", "Idle"],
  ["Disconnected", "Error"],
];

describe("ConversationStateMachine — legal transitions", () => {
  for (const [from, to] of LEGAL) {
    it(`allows ${from} → ${to}`, () => {
      const fsm = new ConversationStateMachine();
      // Walk to the source state via the shortest legal path.
      walkTo(fsm, from);
      const r = fsm.transition(to, "manual");
      expect(r.ok).toBe(true);
    });
  }
});

describe("ConversationStateMachine — illegal transitions", () => {
  // Build the set of legal pairs once.
  const legalSet = new Set(LEGAL.map(([f, t]) => `${f}->${t}`));
  for (const from of ALL_STATES) {
    for (const to of ALL_STATES) {
      if (from === to) continue;
      if (legalSet.has(`${from}->${to}`)) continue;
      it(`rejects ${from} → ${to}`, () => {
        const fsm = new ConversationStateMachine();
        walkTo(fsm, from);
        const r = fsm.transition(to, "manual");
        expect(r.ok).toBe(false);
        if (!r.ok) {
          expect(r.reason).toBe("illegal_transition");
          expect(r.from).toBe(from);
          expect(r.to).toBe(to);
        }
      });
    }
  }
});

describe("ConversationStateMachine — same-state no-op", () => {
  it("transitioning to the same state is a no-op", () => {
    const fsm = new ConversationStateMachine();
    const listener = vi.fn();
    fsm.subscribe(listener);
    const r = fsm.transition("Idle", "manual");
    expect(r.ok).toBe(true);
    expect(listener).not.toHaveBeenCalled();
  });
});

describe("ConversationStateMachine — generation counter", () => {
  it("increments on every active-turn transition", () => {
    const fsm = new ConversationStateMachine();
    expect(fsm.generation).toBe(0);
    fsm.transition("Listening", "manual"); // gen 1
    expect(fsm.generation).toBe(1);
    fsm.transition("Thinking", "manual"); // gen 2
    expect(fsm.generation).toBe(2);
    fsm.transition("Speaking", "manual"); // gen 3
    expect(fsm.generation).toBe(3);
    fsm.transition("Idle", "manual"); // idle is NOT an active turn
    expect(fsm.generation).toBe(3);
  });

  it("rejects transitions with a stale generation", () => {
    const fsm = new ConversationStateMachine();
    fsm.transition("Listening", "manual"); // gen 1
    fsm.transition("Thinking", "manual"); // gen 2
    const expectedGen = 1;
    const r = fsm.transition("Speaking", "manual", expectedGen);
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.reason).toBe("stale_generation");
    }
  });
});

describe("ConversationStateMachine — listeners", () => {
  it("fires on real transitions, not no-ops", () => {
    const fsm = new ConversationStateMachine();
    const listener = vi.fn();
    fsm.subscribe(listener);
    fsm.transition("Listening", "manual");
    fsm.transition("Listening", "manual"); // no-op
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it("unsubscribe stops further events", () => {
    const fsm = new ConversationStateMachine();
    const listener = vi.fn();
    const off = fsm.subscribe(listener);
    fsm.transition("Listening", "manual");
    off();
    fsm.transition("Thinking", "manual");
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it("a throwing listener does not break the FSM", () => {
    const fsm = new ConversationStateMachine();
    fsm.subscribe(() => { throw new Error("boom"); });
    fsm.subscribe(vi.fn());
    expect(() => fsm.transition("Listening", "manual")).not.toThrow();
    expect(fsm.state).toBe("Listening");
  });
});

describe("ConversationStateMachine — forceState", () => {
  it("forceState bypasses the transition matrix", () => {
    const fsm = new ConversationStateMachine();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => { /* no-op */ });
    // Idle → Speaking is illegal in the normal path.
    fsm.forceState("Speaking", "manual");
    expect(fsm.state).toBe("Speaking");
    warn.mockRestore();
  });
});

/** Walk the FSM to a given state via the shortest legal path.
 *  This is test-infrastructure only — the manager doesn't
 *  use it. */
function walkTo(fsm: ConversationStateMachine, target: ConversationState): void {
  if (fsm.state === target) return;
  // The legal-list above includes Idle as the root, so a
  // BFS from Idle will find every state. We use a small
  // BFS with the legal-set as the graph.
  if (fsm.state !== "Idle") {
    fsm.transition("Idle", "manual");
  }
  const queue: ConversationState[] = ["Idle"];
  const cameFrom = new Map<ConversationState, ConversationState | null>();
  cameFrom.set("Idle", null);
  while (queue.length > 0) {
    const cur = queue.shift()!;
    if (cur === target) break;
    for (const [f, t] of LEGAL) {
      if (f === cur && !cameFrom.has(t)) {
        cameFrom.set(t, cur);
        queue.push(t);
      }
    }
  }
  if (!cameFrom.has(target)) {
    throw new Error(`no legal path to ${target} in test helper`);
  }
  // Reconstruct the path and walk it.
  const path: ConversationState[] = [];
  let cur: ConversationState | null = target;
  while (cur !== null) {
    path.unshift(cur);
    cur = cameFrom.get(cur) ?? null;
  }
  for (let i = 1; i < path.length; i += 1) {
    const r = fsm.transition(path[i]!, "manual");
    if (!r.ok) {
      throw new Error(`could not walk ${path[i - 1]} → ${path[i]} (${r.reason})`);
    }
  }
}
