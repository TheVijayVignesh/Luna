/**
 * DialogueLayer — streaming [SPEAK]…[/SPEAK] extractor.
 *
 * Phase 5.3 architecture: Claude Code is the brain, but its
 * raw output is engineering-style prose. The dialogue layer
 * is a mandatory transform that rewrites the raw output into
 * natural conversational speech by extracting the
 * [SPEAK]…[/SPEAK] blocks Claude Code is instructed to emit.
 *
 * The layer is a streaming state machine: it may receive
 * tokens that split a [SPEAK] tag across boundaries
 * (e.g. "[SP" + "EAK]hello[/SP" + "EAK]"). The tests pin
 * every shape we expect to see in the wild.
 */

import { describe, expect, it, beforeEach } from "vitest";
import { DialogueLayer } from "./dialogueLayer";

describe("DialogueLayer — empty / malformed input", () => {
  let layer: DialogueLayer;
  beforeEach(() => { layer = new DialogueLayer(); });

  it("returns empty spoken text for a token with no [SPEAK] block (no fallback inside one token)", () => {
    const out = layer.processToken({ raw: "I checked the manifest.", rawAccumulated: "I checked the manifest.", index: 0 });
    expect(out).toBe("");
  });

  it("returns empty spoken text for a malformed token (no closing tag yet)", () => {
    const out = layer.processToken({ raw: "[SPEAK]still talking", rawAccumulated: "[SPEAK]still talking", index: 0 });
    expect(out).toBe("");
  });

  it("flush() returns the inside text of an unclosed [SPEAK] block (tag stripped)", () => {
    layer.processToken({ raw: "[SPEAK]incomplete", rawAccumulated: "[SPEAK]incomplete", index: 0 });
    // The block was opened but never closed. The fallback
    // strips the [SPEAK] tag and emits the inside text.
    expect(layer.flush()).toBe("incomplete");
  });

  it("flush() returns empty when there is no buffered state", () => {
    expect(layer.flush()).toBe("");
  });
});

describe("DialogueLayer — complete blocks in a single token", () => {
  let layer: DialogueLayer;
  beforeEach(() => { layer = new DialogueLayer(); });

  it("extracts a single complete block", () => {
    const out = layer.processToken({
      raw: "[SPEAK]Hello there.[/SPEAK]",
      rawAccumulated: "[SPEAK]Hello there.[/SPEAK]",
      index: 0,
    });
    expect(out).toBe("Hello there.");
  });

  it("extracts text outside [SPEAK] as NOTHING (the user never hears raw output)", () => {
    // Claude Code is told to put spoken text inside [SPEAK]
    // and keep tool/MCP output outside. The dialogue layer
    // must NOT speak the outside text.
    const out = layer.processToken({
      raw: "I searched the workspace. [SPEAK]Found it.[/SPEAK]",
      rawAccumulated: "I searched the workspace. [SPEAK]Found it.[/SPEAK]",
      index: 0,
    });
    expect(out).toBe("Found it.");
  });

  it("extracts multiple complete blocks in one token (no space between blocks)", () => {
    const out = layer.processToken({
      raw: "[SPEAK]First.[/SPEAK] [SPEAK]Second.[/SPEAK]",
      rawAccumulated: "[SPEAK]First.[/SPEAK] [SPEAK]Second.[/SPEAK]",
      index: 0,
    });
    // The pre-text between blocks (the " ") is dropped
    // silently — it is engineering prose around the
    // [SPEAK] tags, not part of either block. Word
    // boundaries are preserved by the punctuation
    // inside each block.
    expect(out).toBe("First.Second.");
  });

  it("ignores content before the first opening tag (engineering preamble)", () => {
    const out = layer.processToken({
      raw: "Let me check the file. [SPEAK]Done.[/SPEAK]",
      rawAccumulated: "Let me check the file. [SPEAK]Done.[/SPEAK]",
      index: 0,
    });
    expect(out).toBe("Done.");
  });
});

describe("DialogueLayer — tags split across tokens (the streaming case)", () => {
  let layer: DialogueLayer;
  beforeEach(() => { layer = new DialogueLayer(); });

  it("handles a [SPEAK] tag split across two tokens", () => {
    const t1 = layer.processToken({ raw: "I fixed it. [SP", rawAccumulated: "I fixed it. [SP", index: 0 });
    const t2 = layer.processToken({ raw: "EAK]All good.[/SPEAK]", rawAccumulated: "I fixed it. [SPEAK]All good.[/SPEAK]", index: 1 });
    expect(t1).toBe("");
    expect(t2).toBe("All good.");
  });

  it("handles a [/SPEAK] tag split across two tokens", () => {
    // Optimistic emission: the partial close-tag prefix
    // "[/SP" is enough to commit the inside text on the
    // first token. The second token completes the close
    // tag and emits nothing more.
    const t1 = layer.processToken({ raw: "[SPEAK]Hello there.[/SP", rawAccumulated: "[SPEAK]Hello there.[/SP", index: 0 });
    const t2 = layer.processToken({ raw: "EAK]", rawAccumulated: "[SPEAK]Hello there.[/SPEAK]", index: 1 });
    expect(t1).toBe("Hello there.");
    expect(t2).toBe("");
  });

  it("handles a [SPEAK] tag split across three tokens", () => {
    // Optimistic emission: the buffer never has a partial
    // CLOSE_TAG prefix in t1 or t2 (it's all in the open
    // tag), so the inside text is committed when the
    // close tag lands in t3.
    const t1 = layer.processToken({ raw: "[S", rawAccumulated: "[S", index: 0 });
    const t2 = layer.processToken({ raw: "PEAK]Hel", rawAccumulated: "[SPEAK]Hel", index: 1 });
    const t3 = layer.processToken({ raw: "lo.[/SPEAK]", rawAccumulated: "[SPEAK]Hello.[/SPEAK]", index: 2 });
    expect(t1).toBe("");
    expect(t2).toBe("");
    expect(t3).toBe("Hello.");
  });

  it("handles two blocks whose tags straddle token boundaries", () => {
    const t1 = layer.processToken({ raw: "[SPEAK]First sentence.[/SPE", rawAccumulated: "[SPEAK]First sentence.[/SPE", index: 0 });
    const t2 = layer.processToken({ raw: "AK] [SPE", rawAccumulated: "[SPEAK]First sentence.[/SPEAK] [SPE", index: 1 });
    const t3 = layer.processToken({ raw: "AK]Second.[/SPEAK]", rawAccumulated: "[SPEAK]First sentence.[/SPEAK] [SPEAK]Second.[/SPEAK]", index: 2 });
    expect(t1).toBe("First sentence.");
    expect(t2).toBe("");
    expect(t3).toBe("Second.");
  });
});

describe("DialogueLayer — reset between turns", () => {
  it("reset() drops any buffered partial state from a previous turn", () => {
    const layer = new DialogueLayer();
    layer.processToken({ raw: "[SPEAK]unfinished", rawAccumulated: "[SPEAK]unfinished", index: 0 });
    layer.reset();
    expect(layer.flush()).toBe("");
    const out = layer.processToken({ raw: "[SPEAK]fresh turn.[/SPEAK]", rawAccumulated: "[SPEAK]fresh turn.[/SPEAK]", index: 1 });
    expect(out).toBe("fresh turn.");
  });
});

describe("DialogueLayer — Claude Code ignores the [SPEAK] directive (fallback)", () => {
  // Worst case: Claude Code produces raw output without any
  // [SPEAK] tags. The dialogue layer must still emit SOMETHING
  // (silence is worse than verbose). The fallback is to
  // speak the entire raw text on flush().
  it("flush() returns the full raw text when there are no tags", () => {
    const layer = new DialogueLayer();
    layer.processToken({ raw: "I checked the manifest.", rawAccumulated: "I checked the manifest.", index: 0 });
    expect(layer.flush()).toBe("I checked the manifest.");
  });

  it("flush() returns the inside text of an unclosed [SPEAK] block (tag stripped)", () => {
    const layer = new DialogueLayer();
    layer.processToken({ raw: "[SPEAK]unfinished", rawAccumulated: "[SPEAK]unfinished", index: 0 });
    // No closing tag. The fallback strips the [SPEAK] tag
    // and returns the inside text — the user hears
    // "unfinished", not "[SPEAK]unfinished".
    expect(layer.flush()).toBe("unfinished");
  });
});

describe("DialogueLayer — internal [MEMORY] notes never reach the spoken stream", () => {
  it("strips [MEMORY] blocks inside a [SPEAK] emission", () => {
    const layer = new DialogueLayer();
    const out = layer.processToken({
      raw: "[MEMORY]preferences: voice = warm[/MEMORY][SPEAK]Got it.[/SPEAK]",
      rawAccumulated: "",
      index: 0,
    });
    expect(out).toBe("Got it.");
  });

  it("flush fallback never speaks a [MEMORY]-only turn", () => {
    const layer = new DialogueLayer();
    layer.processToken({
      raw: "[MEMORY]project: name = companion[/MEMORY]",
      rawAccumulated: "",
      index: 0,
    });
    expect(layer.flush()).toBe("");
  });
});
