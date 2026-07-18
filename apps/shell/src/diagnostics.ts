/**
 * Frontend diagnostics — capture browser console + errors and
 * surface them through a Tauri event so the Rust shell can log
 * them. Also writes a mirror to `localStorage` under the key
 * `__assistant_diag_log__` so dev tools / debugging sessions can
 * recover the boot transcript even if the Rust consumer is not
 * yet wired.
 */
import { emit as tauriEmit } from "@tauri-apps/api/event";

const CHANNEL = "assistant://diagnostics";
const MIRROR_KEY = "__assistant_diag_log__";
const MIRROR_MAX = 500;

interface DiagPayload {
  level: "log" | "warn" | "error" | "info" | "debug";
  source: string;
  message: string;
  ts_ms: number;
}

const INTERNAL_FLAG = Symbol.for("__assistant_diag_internal__");

function nowMs(): number {
  return Date.now();
}

function mirrorAppend(line: string): void {
  try {
    const raw = localStorage.getItem(MIRROR_KEY);
    const arr: string[] = raw ? (JSON.parse(raw) as string[]) : [];
    arr.push(line);
    while (arr.length > MIRROR_MAX) arr.shift();
    localStorage.setItem(MIRROR_KEY, JSON.stringify(arr));
  } catch { /* localStorage unavailable */ }
}

function send(payload: DiagPayload): void {
  // Mirror to localStorage first so the transcript survives even
  // if the Tauri event emit fails.
  mirrorAppend(JSON.stringify(payload));
  // Forward to the Rust shell.
  try {
    void tauriEmit(CHANNEL, payload);
  } catch {
    /* not in Tauri context; ignore */
  }
  // Also write to the browser console via a flag-marked object so
  // the hook does not re-fire.
  try {
    const tagged = { [INTERNAL_FLAG]: true, level: payload.level, message: payload.message };
    const m = payload.level === "info" ? "log" : payload.level;
    // eslint-disable-next-line no-console
    console[m](tagged);
  } catch {
    /* ignore */
  }
}

export function installDiagnostics(): void {
  // 1. Hook console methods. The hook checks for the INTERNAL_FLAG
  //    on the first argument; internal forwards are passed through
  //    without re-emitting.
  const levels: Array<"log" | "warn" | "error" | "info" | "debug"> = [
    "log",
    "info",
    "warn",
    "error",
    "debug",
  ];
  for (const level of levels) {
    const orig = console[level].bind(console);
    console[level] = (...args: unknown[]) => {
      // Pass-through for our own internal logs.
      if (args.length > 0) {
        const first = args[0] as unknown;
        if (
          first !== null &&
          typeof first === "object" &&
          (first as Record<symbol, unknown>)[INTERNAL_FLAG] === true
        ) {
          // Reconstruct a clean log line.
          const tagged = first as { level: string; message: string };
          orig(`[${tagged.level}] ${tagged.message}`);
          return;
        }
      }
      try {
        const msg = args
          .map((a) => {
            if (typeof a === "string") return a;
            if (a instanceof Error) return `${a.name}: ${a.message}\n${a.stack ?? ""}`;
            try {
              return JSON.stringify(a);
            } catch {
              return String(a);
            }
          })
          .join(" ");
        send({ level, source: "console", message: msg, ts_ms: nowMs() });
      } catch {
        /* never break the original */
      }
      orig(...args);
    };
  }

  // 2. Hook unhandled errors.
  window.addEventListener("error", (e) => {
    send({
      level: "error",
      source: "window.error",
      message: `${e.message} (${e.filename}:${e.lineno}:${e.colno})`,
      ts_ms: nowMs(),
    });
  });
  window.addEventListener("unhandledrejection", (e) => {
    const reason = e.reason instanceof Error
      ? `${e.reason.name}: ${e.reason.message}`
      : String(e.reason);
    send({ level: "error", source: "unhandledrejection", message: reason, ts_ms: nowMs() });
  });

  send({ level: "info", source: "diagnostics", message: "diagnostics installed", ts_ms: nowMs() });
}
