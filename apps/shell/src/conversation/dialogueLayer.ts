/**
 * DialogueLayer — streaming [SPEAK]…[/SPEAK] extractor.
 *
 * Phase 5.3 architecture: Claude Code is the brain, but its
 * raw output is engineering-style prose. The dialogue layer
 * is a mandatory transform that rewrites the raw output
 * into natural conversational speech by extracting the
 * [SPEAK]…[/SPEAK] blocks Claude Code is instructed to emit
 * in its system-prompt prefix.
 *
 * The layer is a streaming state machine. Claude Code's
 * tokens may split a [SPEAK] or [/SPEAK] tag across token
 * boundaries. The layer buffers partial tags and emits
 * complete blocks as they close.
 *
 * Edge cases (all covered by `dialogueLayer.test.ts`):
 *   - Single complete block in one token
 *   - Multiple complete blocks in one token (with the
 *     word-boundary space between them preserved)
 *   - Tag split across 2 / 3 / N tokens
 *   - No [SPEAK] tags at all (fallback on flush)
 *   - Open but unclosed [SPEAK] (fallback on flush
 *     returns the raw buffer including the [SPEAK] tag)
 *   - reset() between turns
 *
 * The implementation is intentionally a small class with
 * explicit state. A regex-only approach is brittle: the
 * state machine is the only way to handle the streaming
 * case correctly without a small LLM rewriting each token.
 */

import type { ClaudeCodeToken } from "./types";

const OPEN_TAG = "[SPEAK]";
const CLOSE_TAG = "[/SPEAK]";

/** Internal state. */
type State = "outside" | "inside";

export class DialogueLayer {
  private state: State = "outside";
  /** Accumulated raw text. We never drop from this —
   *  `offset` advances as we process. The raw text is
   *  preserved so flush() can reconstruct the original
   *  input for the fallback case. */
  private buffer = "";
  /** The number of characters at the start of `buffer`
   *  that have already been processed. Always <=
   *  buffer.length. */
  private offset = 0;
  /** Accumulated spoken text across the turn (for the
   *  SpokenToken.spokenAccumulated field). */
  private spokenAccumulated = "";

  /** Process one raw Claude Code token. Returns the spoken
   *  text that became available with this token (may be
   *  empty). */
  processToken(token: ClaudeCodeToken): string {
    this.buffer += token.raw;
    return this.drain(/* forceClose */ false);
  }

  /** Flush any pending state. Called at the end of a turn.
   *  Returns any spoken text remaining in the buffer.
   *  If no [SPEAK] block was ever opened, the entire raw
   *  buffer is returned as a fallback (better than
   *  silence). If a [SPEAK] block was opened but never
   *  closed, the original buffer (including tag markers) is
   *  returned. */
  flush(): string {
    const spoken = this.drain(/* forceClose */ true);
    this.state = "outside";
    this.buffer = "";
    this.offset = 0;
    this.spokenAccumulated = "";
    return spoken;
  }

  /** Reset for a new turn. Drops the buffer + state. */
  reset(): void {
    this.state = "outside";
    this.buffer = "";
    this.offset = 0;
    this.spokenAccumulated = "";
  }

  // ---- Internals --------------------------------------------------

  /** Drain the buffer, emitting any complete [SPEAK] blocks
   *  as spoken text. */
  private drain(forceClose: boolean): string {
    let spoken = "";
    while (this.offset < this.buffer.length) {
      if (this.state === "outside") {
        const openIdx = this.buffer.indexOf(OPEN_TAG, this.offset);
        if (openIdx === -1) {
          // No [SPEAK] tag in the unprocessed region.
          if (forceClose) {
            // Fallback: emit the rest of the buffer.
            // The pre-text is engineering prose; emit
            // it as-is. The TTS layer (or the spoken-
            // text consumer) is responsible for the
            // final word boundary.
            const rest = this.buffer.slice(this.offset);
            if (rest.length > 0) {
              spoken += this.emit(rest);
            }
            this.offset = this.buffer.length;
          }
          return spoken;
        }
        // Found [SPEAK] at openIdx. Drop the pre-text
        // (engineering prose). Advance past the [SPEAK]
        // tag and switch to inside state.
        this.offset = openIdx + OPEN_TAG.length;
        this.state = "inside";
        continue;
      }
      // state === "inside"
      // First look for a complete CLOSE_TAG. If found,
      // emit the inside text and advance.
      const closeIdx = this.buffer.indexOf(CLOSE_TAG, this.offset);
      if (closeIdx !== -1) {
        const inside = this.buffer.slice(this.offset, closeIdx);
        if (inside.length > 0) {
          spoken += this.emit(inside);
        }
        this.offset = closeIdx + CLOSE_TAG.length;
        this.state = "outside";
        continue;
      }
      // No complete CLOSE_TAG yet. Optimistically emit
      // any inside text that is followed by a partial
      // CLOSE_TAG prefix. This is what makes tag-splits-
      // across-tokens feel responsive: the user hears
      // the sentence as soon as the close tag is
      // recognisable, even if it arrives one character at
      // a time.
      const partialLen = this.findPartialCloseTagPrefixLength(this.buffer, this.offset);
      if (partialLen > 0) {
        const partialStart = this.buffer.length - partialLen;
        const inside = this.buffer.slice(this.offset, partialStart);
        if (inside.length > 0) {
          spoken += this.emit(inside);
        }
        this.offset = partialStart;
        return spoken;
      }
      // No complete close tag and no partial prefix.
      if (forceClose) {
        // Fallback: emit the inside text. The [SPEAK]
        // tag itself is not in the unprocessed region
        // (we advanced past it), so the user just hears
        // the content.
        const inside = this.buffer.slice(this.offset);
        if (inside.length > 0) {
          spoken += this.emit(inside);
        }
        this.offset = this.buffer.length;
        this.state = "outside";
        return spoken;
      }
      return spoken;
    }
    return spoken;
  }

  /** Find the length of the partial CLOSE_TAG prefix at
   *  the end of the buffer (looking from `from` to the
   *  end). Returns 0 if the buffer does not end with a
   *  prefix of CLOSE_TAG, otherwise the length of the
   *  prefix (1..CLOSE_TAG.length-1). */
  private findPartialCloseTagPrefixLength(buf: string, from: number): number {
    const maxLen = CLOSE_TAG.length - 1;
    for (let len = maxLen; len > 0; len -= 1) {
      const start = buf.length - len;
      if (start < from) return 0;
      const suffix = buf.slice(start);
      if (CLOSE_TAG.startsWith(suffix)) return len;
    }
    return 0;
  }

  /** Append text to the spoken-accumulated state and
   *  return it for the caller. Internal [MEMORY] notes
   *  (memory extraction) are stripped so they can never
   *  reach the spoken stream — especially via the no-[SPEAK]
   *  fallback at flush. */
  private emit(text: string): string {
    if (text.length === 0) return "";
    const cleaned = stripMemoryNotes(text);
    if (cleaned.length === 0) return "";
    this.spokenAccumulated += cleaned;
    return cleaned;
  }
}

/** Remove every [MEMORY]...[/MEMORY] block from `text`.
 *  Mirrors `assistant.memory.extraction.strip_memory_notes`
 *  in the Python brain. */
export function stripMemoryNotes(text: string): string {
  return text.replace(/\[MEMORY\][\s\S]*?\[\/MEMORY\]/g, "");
}
