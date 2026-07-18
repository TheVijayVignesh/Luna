/**
 * App.tsx — regression test for the parallel-path bug.
 *
 * Phase 5.2's primary objective was to remove the
 * temporary duplication where App.tsx routed voice events
 * to `sceneRoot.setState()` directly while the
 * ConversationManager existed in parallel. This test
 * statically checks the App.tsx source for the patterns
 * that would re-introduce the bug.
 *
 * The test does NOT execute App.tsx; it reads the file as
 * text and greps. That's the lightest possible way to pin
 * a structural invariant. If the constraint ever changes,
 * the test can be updated to reflect the new contract.
 */

import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";

const HERE = dirname(fileURLToPath(import.meta.url));
const APP_TSX = resolve(HERE, "App.tsx");
const APP_SOURCE = readFileSync(APP_TSX, "utf8");

describe("App.tsx — no parallel conversation path (Phase 5.2 invariant)", () => {
  it("does not subscribe to assistant://voice_event inline", () => {
    // The TauriVoiceAdapter owns this subscription. If a
    // future change re-introduces an inline listen(), the
    // adapter's two state-paths (one via the manager,
    // one bypassing it) will fight each other and the
    // conversation loop will desync.
    expect(APP_SOURCE).not.toMatch(/listen<.*>\(\s*["']assistant:\/\/voice_event["']/);
  });
  it("does not call sceneRoot.setState() with conversation-driven states", () => {
    // setState is reserved for scale/visibility tweaks.
    // Conversation states (listening/thinking/speaking)
    // must flow through the ConversationManager.
    const forbiddenCalls = [
      /setState\(\s*["']listening["']\s*\)/,
      /setState\(\s*["']thinking["']\s*\)/,
      /setState\(\s*["']speaking["']\s*\)/,
      /setState\(\s*["']error["']\s*\)/,
    ];
    for (const pattern of forbiddenCalls) {
      expect(APP_SOURCE).not.toMatch(pattern);
    }
  });
  it("does not call sceneRoot.onTtsStart / onTtsEnd inline (audio routes through manager)", () => {
    expect(APP_SOURCE).not.toMatch(/sr\.onTtsStart\(/);
    expect(APP_SOURCE).not.toMatch(/sr\.onTtsEnd\(/);
  });
  it("constructs a TauriVoiceAdapter and mounts it", () => {
    // The adapter is the bridge between Tauri events and
    // the manager. App.tsx must instantiate it after the
    // manager is created.
    expect(APP_SOURCE).toMatch(/TauriVoiceAdapter/);
  });
});
