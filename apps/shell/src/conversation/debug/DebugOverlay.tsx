/**
 * DebugOverlay — manual conversation state trigger UI.
 *
 * Phase 5.1 ships with a dev-only overlay so the user can
 * cycle through every conversation state and visually
 * verify the avatar's behaviour (glow, idle hint, mood
 * expression, speech bubble) without standing up the full
 * voice pipeline. The overlay is enabled by the manifest's
 * `conversation.debugOverlay` flag (default false in
 * production; the dev scripts set it true).
 *
 * Each button calls into the manager's public API. The
 * overlay is purely a UI layer — it never mutates state
 * directly.
 *
 * Layout: a small fixed panel in the top-left corner of the
 * desktop panel. The panel is `data-tauri-no-drag` so it
 * doesn't fight the avatar drag region.
 */

import { useEffect, useState } from "react";
import type { ConversationManager } from "../ConversationManager";
import type { ConversationState } from "../types";

interface DebugOverlayProps {
  manager: ConversationManager;
}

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

export function DebugOverlay({ manager }: DebugOverlayProps): JSX.Element {
  const [state, setState] = useState<ConversationState>(manager.state);
  const [generation, setGeneration] = useState<number>(manager.generation);
  const [lastEvent, setLastEvent] = useState<string>("");

  useEffect(() => {
    const offState = (manager as unknown as {
      fsm: { subscribe: (l: (from: ConversationState, to: ConversationState) => void) => () => void };
    }).fsm.subscribe((_from, to) => setState(to));
    const offEvents = manager.subscribe((ev) => {
      // Every event variant carries either `at` (state-level
      // events) or `receivedAt` / `startedAt` (data-level
      // events). Normalise to a single timestamp.
      const t = "at" in ev
        ? ev.at
        : "receivedAt" in ev
          ? (ev as { receivedAt: number }).receivedAt
          : "startedAt" in ev
            ? (ev as { startedAt: number }).startedAt
            : performance.now();
      setLastEvent(`${ev.type} @ ${Math.round(t)}ms`);
    });
    const tick = window.setInterval(() => setGeneration(manager.generation), 200);
    return () => {
      offState();
      offEvents();
      window.clearInterval(tick);
    };
  }, [manager]);

  return (
    <div
      className="fixed top-2 left-2 z-50 select-none"
      data-tauri-no-drag
      style={{
        background: "rgba(20,20,28,0.78)",
        color: "#dde2ee",
        font: "11px ui-monospace, SFMono-Regular, Menlo, monospace",
        padding: "8px 10px",
        borderRadius: 6,
        pointerEvents: "auto",
        maxWidth: 240,
        border: "1px solid rgba(255,255,255,0.08)",
      }}
    >
      <div style={{ fontWeight: 600, marginBottom: 6 }}>
        conversation <span style={{ color: "#9af" }}>{state}</span>
        <span style={{ color: "#888", marginLeft: 6 }}>gen {generation}</span>
      </div>
      <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 4, marginBottom: 6 }}>
        {ALL_STATES.map((s) => (
          <button
            key={s}
            type="button"
            onClick={() => manager.forceTransition(s, "manual")}
            style={{
              font: "10px ui-monospace, SFMono-Regular, Menlo, monospace",
              padding: "2px 4px",
              borderRadius: 3,
              border: "1px solid rgba(255,255,255,0.10)",
              background: s === state ? "rgba(120,180,255,0.25)" : "rgba(255,255,255,0.04)",
              color: s === state ? "#cdeaff" : "#aab",
              cursor: "pointer",
            }}
          >
            {s}
          </button>
        ))}
      </div>
      <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 4, marginBottom: 6 }}>
        <button
          type="button"
          onClick={() => manager.onPartialTranscript({ text: "hello there", utteranceId: "dbg", isFinal: false, receivedAt: performance.now() })}
          style={btnStyle}
        >
          partial: hello
        </button>
        <button
          type="button"
          onClick={() => manager.onFinalTranscript({ text: "hello there", utteranceId: "dbg", isFinal: true, receivedAt: performance.now() })}
          style={btnStyle}
        >
          final: hello
        </button>
        <button
          type="button"
          onClick={() => manager.interrupt("manual")}
          style={btnStyle}
        >
          interrupt
        </button>
        <button
          type="button"
          onClick={() => manager.setSleeping(!manager.state.includes("Sleep")).catch(() => { /* no wake word */ })}
          style={btnStyle}
        >
          sleep toggle
        </button>
        <button
          type="button"
          onClick={() => manager.setMuted(!manager.state.includes("Mute"))}
          style={btnStyle}
        >
          mute toggle
        </button>
        <button
          type="button"
          onClick={() => manager.setConnected(manager.state !== "Disconnected")}
          style={btnStyle}
        >
          connect toggle
        </button>
      </div>
      <div style={{ fontSize: 9, color: "#7a8090", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
        {lastEvent || "—"}
      </div>
    </div>
  );
}

const btnStyle: React.CSSProperties = {
  font: "10px ui-monospace, SFMono-Regular, Menlo, monospace",
  padding: "2px 4px",
  borderRadius: 3,
  border: "1px solid rgba(255,255,255,0.10)",
  background: "rgba(255,255,255,0.04)",
  color: "#aab",
  cursor: "pointer",
};
