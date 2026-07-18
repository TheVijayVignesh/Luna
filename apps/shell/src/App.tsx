/**
 * App — the only React component. Wires the companion module
 * to the Tauri events.
 *
 * Layout, end to end:
 *
 *   window (Tauri)
 *     └── <div id="root">            transparent
 *           ├── <canvas/>            the WebGL canvas; receives
 *           │                        the avatar + stand + glow
 *           └── <SpeechBubble/>      a DOM bubble that fades
 *                                    in/out on TTS
 *
 * No dashboard. No cards. No labels. No debug UI. The avatar
 * is the interface.
 *
 * On mount we:
 *   1. Load the ConfigurationManager (async; awaits the
 *      global + active companion manifest).
 *   2. Construct the SpeechBubbleController + Renderer +
 *      SceneRoot and wire them together.
 *   3. Subscribe to the brain's voice events; route TTS
 *      start/end into the SceneRoot, and route VAD/wake/stt
 *      into the state machine.
 *
 * TTS audio is played via WebAudio. Viseme and amplitude are
 * forwarded into the SceneRoot so the avatar's mouth moves.
 */

import { useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { emit } from "@tauri-apps/api/event";

import {
  ConfigurationManager,
  Renderer,
  SceneRoot,
  SpeechBubble,
  SpeechBubbleController,
} from "./companion";
import {
  AnimationAdapter,
  BrainClaudeCode,
  ConsoleTelemetry,
  ConversationManager,
  SpeechBubbleAdapter,
  TauriEventBus,
  TauriVoiceAdapter,
  WebAudioPlayer,
} from "./conversation";
import { DebugOverlay } from "./conversation/debug/DebugOverlay";

// BrainStatus is now defined by TauriVoiceAdapter; we
// re-use that shape where App.tsx needs to print it.

/** Module-level handle on the live SceneRoot. The voice-event
 *  subscription is owned by the TauriVoiceAdapter (5.2) and
 *  routes through the ConversationManager. The SceneRoot is
 *  only updated through the animation + bubble adapters, which
 *  are wired to the manager. */
let activeSceneRoot: SceneRoot | null = null;

/** Phase 5.1 — module-level handle on the live
 *  ConversationManager. The debug overlay reads this so
 *  it doesn't have to be passed through React props. The
 *  manager is created in the boot effect (alongside the
 *  SceneRoot) and disposed with it. */
let activeConversationManager: ConversationManager | null = null;

export function App(): JSX.Element {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const panelRef = useRef<HTMLDivElement | null>(null);
  const bubbleRef = useRef<SpeechBubbleController | null>(null);
  const [ready, setReady] = useState(false);
  const [bootError, setBootError] = useState<string | null>(null);
  // Phase 5.1: tick the debug overlay's re-render. The
  // overlay itself reads `activeConversationManager` from
  // module scope, but React needs a state change to mount
  // the overlay after the manager is constructed. We poll
  // at 4 Hz; that's plenty for a dev-only UI.
  const [debugTick, setDebugTick] = useState(0);
  useEffect(() => {
    if (!ready) return;
    const t = window.setInterval(
      () => setDebugTick((n) => (n + 1) % 1_000_000),
      250,
    );
    return () => window.clearInterval(t);
  }, [ready]);
  // The dev scripts enable the overlay; the production
  // manifest keeps it off.
  const showDebugOverlay =
    ready &&
    activeConversationManager !== null &&
    typeof window !== "undefined" &&
    (window.location.search.includes("debug=conv") ||
      (typeof localStorage !== "undefined" &&
        localStorage.getItem("assistant.debugOverlay") === "1"));
  // Reference debugTick so React re-renders on each tick.
  void debugTick;

  // ---- 1. Boot the companion module. -------------------------------
  useEffect(() => {
    const canvas = canvasRef.current;
    const panel = panelRef.current;
    if (!canvas || !panel) return;
    let mounted = true;
    let sceneRoot: SceneRoot | null = null;
    let renderer: Renderer | null = null;
    let convManager: ConversationManager | null = null;

    (async () => {
      try {
        // First call to invoke confirms the React side reached
        // this point and the Tauri IPC works.
        try {
          await invoke("renderer_alive", { stage: "react-effect-enter" });
        } catch {
          /* ignore */
        }
        console.info("[boot] ConfigurationManager.create() …");
        const config = await ConfigurationManager.create();
        try {
          await invoke("renderer_alive", { stage: "config-loaded" });
        } catch {
          /* ignore */
        }
        console.info(
          "[boot] companion loaded:",
          config.getActiveCompanion().id,
        );
        const bubble = new SpeechBubbleController(
          config.getActiveCompanion().bubble,
        );
        bubbleRef.current = bubble;
        console.info("[boot] creating Renderer …");
        renderer = new Renderer(canvas, {
          onSilhouette: publishSilhouetteMask,
        });
        console.info("[boot] creating SceneRoot …");
        sceneRoot = new SceneRoot({
          renderer,
          config,
          speechBubble: bubble,
          panel,
        });
        console.info("[boot] sceneRoot.mount() …");
        await sceneRoot.mount();
        try {
          await invoke("renderer_alive", { stage: "scene-mounted" });
        } catch {
          /* ignore */
        }
        console.info("[boot] sceneRoot.mount() done — companion alive");
        console.info("[boot] renderer.start() …");
        renderer.start();
        if (!mounted) return;
        activeSceneRoot = sceneRoot;
        // Phase 5.1: construct the ConversationManager. 5.1
        // ships the manager + state machine + interfaces, but
        // no real wake word / STT / LLM / TTS. The manager
        // runs the state machine, drives the animation state
        // and the speech bubble, and exposes a debug trigger
        // API. The voice subsystems arrive in 5.2/5.3.
        const active = config.getActiveCompanion();
        const convConfig = (active.conversation ??
          {}) as unknown as import("./conversation").ConversationConfig;
        convManager = new ConversationManager({
          config: convConfig,
          animation: new AnimationAdapter({
            setState: (s) => sceneRoot?.setState(s),
            hintIdleState: (n) => sceneRoot?.hintIdleState(n),
          }),
          bubble: new SpeechBubbleAdapter({
            show: (t) => sceneRoot?.onTtsStart(t),
            hide: () => sceneRoot?.onTtsEnd(),
          }),
          telemetry: new ConsoleTelemetry(false),
          audioPlayer: new WebAudioPlayer({
            // Phase 5.5: the audio player drives the avatar's mouth from
            // the per-~20 ms viseme stream (synced to playback) instead of
            // amplitude faking.
            onViseme: (v) => sceneRoot?.onTtsViseme(v),
          }),
          // Phase 5.4: claudeCode is wired in the IPC effect
          // below (it shares the TauriEventBus with the voice
          // adapter). We pass it via a setter hook on the
          // manager so the construction order doesn't matter.
          // The setter is read by the manager on every turn.
        });
        activeConversationManager = convManager;
        await convManager.start();
        setReady(true);
        console.info("[boot] done — setReady(true)");
        try {
          await invoke("renderer_alive", { stage: "boot-complete" });
        } catch {
          /* ignore */
        }
      } catch (err) {
        if (!mounted) return;
        const msg = err instanceof Error ? err.message : String(err);
        setBootError(msg);
        console.error("[shell] companion boot failed:", err);
      }
    })().catch((err) => console.error("[shell] boot error:", err));

    return () => {
      mounted = false;
      activeSceneRoot = null;
      activeConversationManager = null;
      convManager?.dispose();
      sceneRoot?.dispose();
      renderer?.stop();
    };
  }, []);

  // ---- 2. Brain event wiring. --------------------------------------
  // ---- 2. TauriVoiceAdapter (Phase 5.2) + BrainClaudeCode (5.4) ----
  // The TauriVoiceAdapter owns the `assistant://voice_event`
  // and `assistant://status` subscriptions. The
  // BrainClaudeCode owns the `assistant://claude_code_event`
  // subscription and the `assistant://user_turn` publish
  // channel. Both adapters share the same TauriEventBus.
  // The BrainClaudeCode is constructed first so the
  // manager's `claudeCode` slot can be filled in before
  // any turn fires.
  useEffect(() => {
    // The manager is created asynchronously in the boot effect
    // above; this effect must wait for it. Without the `ready`
    // gate (and dependency), this effect runs at mount when
    // `activeConversationManager` is still null, returns early,
    // and never re-runs — leaving the voice adapter + claudeCode
    // unwired (wake/stt events are dropped and turns never sent).
    if (!ready) return;
    let voiceAdapter: TauriVoiceAdapter | null = null;
    let brainCc: BrainClaudeCode | null = null;
    (async () => {
      const mgr = activeConversationManager;
      if (!mgr) return;
      // The bus is a thin wrapper over the Tauri event API
      // so the adapter is unit-testable. In production it
      // delegates to `listen()` from `@tauri-apps/api/event`.
      const { listen } = await import("@tauri-apps/api/event");
      const bus = new TauriEventBus(listen);
      // Phase 5.4: BrainClaudeCode is the shell-side
      // IClaudeCode implementation. It talks to the
      // brain's persistent Claude Code session over
      // IPC. The brain publishes speak_delta /
      // claude_code_token / claude_code_end / session
      // lifecycle events on the claude_code_event
      // channel; BrainClaudeCode routes them to the
      // active IClaudeCodeTurnHandle.
      brainCc = new BrainClaudeCode({
        bus,
        // Phase 5.5: turns + barge-in cancel are routed to the brain
        // through Tauri commands (the legacy `assistant://user_turn`
        // event path never reached the brain — the renderer can't emit
        // to Rust via the bus).
        sendTurn: async (turn) => {
          const res = await invoke<{ ok: boolean; error?: string | null }>(
            "brain_send_turn",
            {
              text: turn.text,
              sessionId: turn.sessionId ?? null,
              generation: turn.generation ?? null,
            },
          );
          if (!res.ok) throw new Error(res.error ?? "brain_send_turn failed");
        },
        cancelTurn: async () => {
          const res = await invoke<{ ok: boolean; error?: string | null }>(
            "brain_cancel_turn",
          );
          if (!res.ok) throw new Error(res.error ?? "brain_cancel_turn failed");
        },
      });
      brainCc.start();
      // Wire the manager to the BrainClaudeCode via the
      // exposed __test__setClaudeCode hook. (The hook is
      // not test-only; it's the integration seam for
      // late-bound wiring of the claudeCode dependency.)
      (
        mgr as unknown as {
          __test__setClaudeCode: (cc: BrainClaudeCode) => void;
        }
      ).__test__setClaudeCode(brainCc);
      voiceAdapter = new TauriVoiceAdapter({ bus, manager: mgr });
      await voiceAdapter.start();
    })().catch((err: unknown) =>
      console.error("[shell] voice adapter start failed:", err),
    );
    return () => {
      voiceAdapter?.stop();
      voiceAdapter = null;
      brainCc?.stop();
      brainCc = null;
    };
  }, [ready]);

  // The listen / UnlistenFn imports are now only used by
  // the TauriEventBus. App.tsx no longer subscribes to
  // voice events directly.

  // ---- 3. Position-persistence debounce. ---------------------------
  useEffect(() => {
    const onMouseUp = (): void => {
      invoke("save_current_position").catch(() => {
        /* backend not ready */
      });
    };
    window.addEventListener("mouseup", onMouseUp);
    return () => window.removeEventListener("mouseup", onMouseUp);
  }, []);

  // ---- 4. Heartbeat. -------------------------------------------------
  useEffect(() => {
    const timer = window.setInterval(async () => {
      try {
        await invoke("brain_hello", { world: "ping" });
      } catch {
        /* brain offline; renderer doesn't need to know */
      }
    }, 5_000);
    return () => window.clearInterval(timer);
  }, []);

  // ---- 5. Keyboard shortcuts. ---------------------------------------
  // 1/2/3/4 → tiny/small/medium/large. Hidden affordance; the
  // spec calls out "Tiny/Small/Medium/Large" as a feature and
  // the keyboard is the cheapest UI for it. A future companion-
  // switcher UI can replace this.
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      // Ignore key events while the user is typing in an input.
      if (e.target instanceof HTMLElement) {
        const tag = e.target.tagName;
        if (tag === "INPUT" || tag === "TEXTAREA") return;
      }
      const sr = activeSceneRoot;
      if (!sr) return;
      switch (e.key) {
        case "1":
          sr.setScale("tiny");
          break;
        case "2":
          sr.setScale("small");
          break;
        case "3":
          sr.setScale("medium");
          break;
        case "4":
          sr.setScale("large");
          break;
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  return (
    <div
      ref={panelRef}
      className="h-full w-full select-none"
      data-tauri-drag-region
      style={{ cursor: "grab" }}
    >
      <canvas
        ref={canvasRef}
        className="block h-full w-full"
        data-tauri-no-drag
        style={{ pointerEvents: "none" }}
      />
      {ready && bubbleRef.current && (
        <SpeechBubble controller={bubbleRef.current} />
      )}
      {showDebugOverlay && activeConversationManager && (
        <DebugOverlay manager={activeConversationManager} />
      )}
      {bootError && <BootError message={bootError} />}
    </div>
  );
}

function BootError({ message }: { message: string }): JSX.Element {
  return (
    <div
      className="boot-error"
      data-tauri-no-drag
      style={{ pointerEvents: "none" }}
    >
      {message}
    </div>
  );
}

/** Publish the renderer's silhouette to the Rust click-through
 *  hit-test. Replaces the Phase 4.4 wiring (the renderer no
 *  longer imports Tauri directly). */
async function publishSilhouetteMask(target: HTMLCanvasElement): Promise<void> {
  try {
    const ctx = target.getContext("2d", { willReadFrequently: true });
    if (!ctx) return;
    const live = document.querySelector("canvas") as HTMLCanvasElement | null;
    if (!live) return;
    ctx.clearRect(0, 0, target.width, target.height);
    ctx.drawImage(live, 0, 0, target.width, target.height);
    const img = ctx.getImageData(0, 0, target.width, target.height);
    const pixels = img.data;
    const bits = new Uint8Array(Math.ceil((target.width * target.height) / 8));
    for (let i = 0; i < target.width * target.height; i += 1) {
      const a = pixels[i * 4 + 3];
      if (a > 32) {
        bits[i >> 3] |= 1 << (7 - (i & 7));
      }
    }
    let bin = "";
    for (let i = 0; i < bits.length; i += 1)
      bin += String.fromCharCode(bits[i]);
    const b64 = btoa(bin);
    await emit("assistant://silhouette_update", {
      width: target.width,
      height: target.height,
      bits_b64: b64,
    });
  } catch {
    /* non-Tauri env (tests) */
  }
}
