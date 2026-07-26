"""Dialogue layer — streaming [SPEAK]…[/SPEAK] extractor.

Phase 5.4 — this is the Python port of the shell-side
`DialogueLayer` (`apps/shell/src/conversation/dialogueLayer.ts`).
The brain runs Claude Code, feeds its text_delta events
through this layer, and emits the spoken text to the
shell as `speak_delta` events.

The shell-side layer is still useful (it lets the shell
run its own Claude Code instance for offline / debugging
modes), but in the production pipeline the brain is the
authoritative source of the spoken text.

The algorithm is a small state machine. Claude Code's
tokens may split a [SPEAK] or [/SPEAK] tag across token
boundaries. The layer buffers partial tags and emits
complete blocks as they close. The fallback for a missing
or unclosed [SPEAK] is the raw inside text (graceful
degradation — better than silence).

The implementation is intentionally explicit. A regex-only
approach is brittle: the state machine is the only way to
handle the streaming case correctly without a small LLM
rewriting each token.

Mirrors the shell-side `dialogueLayer.ts` byte-for-byte. If
you change one, change the other.
"""

from __future__ import annotations

from dataclasses import dataclass

OPEN_TAG = "[SPEAK]"
CLOSE_TAG = "[/SPEAK]"


@dataclass
class DialogueLayer:
    """Streaming [SPEAK]-block extractor. See module docstring.

    Usage::

        layer = DialogueLayer()
        spoken = layer.process_token("I checked the manifest. [SPEAK]Done.[/SPEAK]")
        # spoken == "Done."
        tail = layer.flush()
        # tail == "" (nothing buffered)

    State is internal; `reset()` is the public way to clear it
    for a new turn.
    """

    _state: str = "outside"  # "outside" | "inside"
    _buffer: str = ""
    _offset: int = 0
    _spoken_accumulated: str = ""

    def process_token(self, raw: str) -> str:
        """Append `raw` to the buffer and return any spoken
        text that became available with this token (may be
        empty)."""
        self._buffer += raw
        return self._drain(force_close=False)

    def flush(self) -> str:
        """Flush any pending state. Called at the end of a
        turn to extract any final spoken text from the
        buffer (including the fallback for raw text with
        no [SPEAK] tags). Resets the layer for the next
        turn."""
        spoken = self._drain(force_close=True)
        self._state = "outside"
        self._buffer = ""
        self._offset = 0
        self._spoken_accumulated = ""
        return spoken

    def reset(self) -> None:
        """Drop the buffer + state for a new turn. Unlike
        `flush()`, this does NOT emit any pending text."""
        self._state = "outside"
        self._buffer = ""
        self._offset = 0
        self._spoken_accumulated = ""

    @property
    def spoken_accumulated(self) -> str:
        """The full spoken text emitted so far this turn."""
        return self._spoken_accumulated

    # ---- Internals -------------------------------------------------

    def _drain(self, force_close: bool) -> str:
        spoken = ""
        while self._offset < len(self._buffer):
            if self._state == "outside":
                open_idx = self._buffer.find(OPEN_TAG, self._offset)
                if open_idx == -1:
                    # No [SPEAK] tag in the unprocessed region.
                    if force_close:
                        rest = self._buffer[self._offset:]
                        if rest:
                            spoken += self._emit(rest)
                        self._offset = len(self._buffer)
                    return spoken
                # Found [SPEAK]. Drop the pre-text and switch
                # to inside state.
                self._offset = open_idx + len(OPEN_TAG)
                self._state = "inside"
                continue
            # state == "inside"
            close_idx = self._buffer.find(CLOSE_TAG, self._offset)
            if close_idx != -1:
                inside = self._buffer[self._offset:close_idx]
                if inside:
                    spoken += self._emit(inside)
                self._offset = close_idx + len(CLOSE_TAG)
                self._state = "outside"
                continue
            # No complete CLOSE_TAG yet. Optimistically emit
            # any inside text that is followed by a partial
            # CLOSE_TAG prefix.
            partial_len = self._partial_close_tag_prefix_length(
                self._buffer, self._offset
            )
            if partial_len > 0:
                partial_start = len(self._buffer) - partial_len
                inside = self._buffer[self._offset:partial_start]
                if inside:
                    spoken += self._emit(inside)
                self._offset = partial_start
                return spoken
            # No complete close tag and no partial prefix.
            if force_close:
                inside = self._buffer[self._offset:]
                if inside:
                    spoken += self._emit(inside)
                self._offset = len(self._buffer)
                self._state = "outside"
                return spoken
            return spoken
        return spoken

    def _partial_close_tag_prefix_length(self, buf: str, from_pos: int) -> int:
        """Find the length of the partial CLOSE_TAG prefix at
        the end of the buffer (looking from `from_pos` to the
        end). Returns 0 if the buffer does not end with a
        prefix of CLOSE_TAG, otherwise the length of the
        prefix (1..len(CLOSE_TAG)-1)."""
        max_len = len(CLOSE_TAG) - 1
        for length in range(max_len, 0, -1):
            start = len(buf) - length
            if start < from_pos:
                return 0
            suffix = buf[start:]
            if CLOSE_TAG.startswith(suffix):
                return length
        return 0

    def _emit(self, text: str) -> str:
        if not text:
            return ""
        # Internal [MEMORY] notes (memory extraction) must never reach the
        # spoken stream — especially via the no-[SPEAK] fallback at flush.
        from assistant.memory.extraction import strip_memory_notes

        text = strip_memory_notes(text)
        if not text:
            return ""
        self._spoken_accumulated += text
        return text
