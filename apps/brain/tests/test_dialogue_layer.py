"""Dialogue layer tests — Python port of the shell-side
`dialogueLayer.test.ts`. Same scenarios, same expectations.

Every test on the shell side MUST have a corresponding test
here. If the algorithm changes, both sides change in lock-step.
"""

from __future__ import annotations

import pytest

from assistant.dialogue import DialogueLayer


# ---- Empty / malformed input -------------------------------------------


def test_empty_token_returns_empty() -> None:
    layer = DialogueLayer()
    out = layer.process_token("")
    assert out == ""


def test_no_speak_tags_returns_empty_for_process_token() -> None:
    layer = DialogueLayer()
    out = layer.process_token("I checked the manifest.")
    assert out == ""


def test_malformed_token_no_closing_tag_returns_empty() -> None:
    layer = DialogueLayer()
    out = layer.process_token("[SPEAK]still talking")
    assert out == ""


def test_flush_with_empty_buffer_returns_empty() -> None:
    layer = DialogueLayer()
    assert layer.flush() == ""


def test_flush_with_unclosed_block_returns_inside_text() -> None:
    layer = DialogueLayer()
    layer.process_token("[SPEAK]incomplete")
    # Tag stripped; the user hears "incomplete", not
    # "[SPEAK]incomplete".
    assert layer.flush() == "incomplete"


# ---- Complete blocks in a single token ---------------------------------


def test_single_complete_block() -> None:
    layer = DialogueLayer()
    out = layer.process_token("[SPEAK]Hello there.[/SPEAK]")
    assert out == "Hello there."


def test_ignores_text_outside_speak_block() -> None:
    """Engineering prose outside [SPEAK] is NEVER spoken."""
    layer = DialogueLayer()
    out = layer.process_token(
        "I searched the workspace. [SPEAK]Found it.[/SPEAK]"
    )
    assert out == "Found it."


def test_multiple_complete_blocks_in_one_token() -> None:
    """No space between blocks (pre-text dropped)."""
    layer = DialogueLayer()
    out = layer.process_token(
        "[SPEAK]First.[/SPEAK] [SPEAK]Second.[/SPEAK]"
    )
    assert out == "First.Second."


def test_ignores_content_before_first_opening_tag() -> None:
    layer = DialogueLayer()
    out = layer.process_token(
        "Let me check the file. [SPEAK]Done.[/SPEAK]"
    )
    assert out == "Done."


# ---- Tags split across tokens -----------------------------------------


def test_open_tag_split_across_two_tokens() -> None:
    """Optimistic emission: a partial close-tag prefix is
    enough to commit the inside text on the first token."""
    layer = DialogueLayer()
    t1 = layer.process_token("[SPEAK]Hello there.[/SP")
    t2 = layer.process_token("EAK]")
    assert t1 == "Hello there."
    assert t2 == ""


def test_close_tag_split_across_two_tokens() -> None:
    layer = DialogueLayer()
    layer.process_token("[SPEAK]Hello there.[/SP")
    t2 = layer.process_token("EAK]")
    assert t2 == ""


def test_open_tag_split_across_three_tokens() -> None:
    layer = DialogueLayer()
    t1 = layer.process_token("[S")
    t2 = layer.process_token("PEAK]Hel")
    t3 = layer.process_token("lo.[/SPEAK]")
    assert t1 == ""
    assert t2 == ""
    assert t3 == "Hello."


def test_two_blocks_straddle_token_boundaries() -> None:
    layer = DialogueLayer()
    t1 = layer.process_token("[SPEAK]First sentence.[/SPE")
    t2 = layer.process_token("AK] [SPE")
    t3 = layer.process_token("AK]Second.[/SPEAK]")
    assert t1 == "First sentence."
    assert t2 == ""
    assert t3 == "Second."


# ---- Reset between turns ----------------------------------------------


def test_reset_drops_buffered_partial_state() -> None:
    layer = DialogueLayer()
    layer.process_token("[SPEAK]unfinished")
    layer.reset()
    assert layer.flush() == ""
    out = layer.process_token("[SPEAK]fresh turn.[/SPEAK]")
    assert out == "fresh turn."


# ---- Fallback (Claude Code ignores the [SPEAK] directive) -----------


def test_flush_returns_full_raw_text_when_no_tags() -> None:
    layer = DialogueLayer()
    layer.process_token("I checked the manifest.")
    assert layer.flush() == "I checked the manifest."


def test_flush_returns_inside_text_for_unclosed_block() -> None:
    """The [SPEAK] tag is stripped in the fallback so the
    user doesn't hear the literal tag markers."""
    layer = DialogueLayer()
    layer.process_token("[SPEAK]unfinished")
    assert layer.flush() == "unfinished"


# ---- Spoken accumulation (the speech-bubble mirror) -----------------


def test_spoken_accumulated_tracks_all_emissions() -> None:
    layer = DialogueLayer()
    layer.process_token("[SPEAK]First.[/SPEAK]")
    layer.process_token("[SPEAK]Second.[/SPEAK]")
    assert layer.spoken_accumulated == "First.Second."


def test_reset_clears_spoken_accumulated() -> None:
    layer = DialogueLayer()
    layer.process_token("[SPEAK]Hello.[/SPEAK]")
    assert layer.spoken_accumulated == "Hello."
    layer.reset()
    assert layer.spoken_accumulated == ""
    layer.process_token("[SPEAK]World.[/SPEAK]")
    assert layer.spoken_accumulated == "World."


def test_flush_clears_spoken_accumulated() -> None:
    layer = DialogueLayer()
    layer.process_token("[SPEAK]Hello.[/SPEAK]")
    layer.flush()
    assert layer.spoken_accumulated == ""


def test_memory_notes_never_emitted_from_speak() -> None:
    """A [MEMORY] note inside the raw stream must never be spoken."""
    layer = DialogueLayer()
    out = layer.process_token(
        "[MEMORY]preferences: voice = warm[/MEMORY][SPEAK]Got it.[/SPEAK]"
    )
    assert out == "Got it."
    assert layer.flush() == ""


def test_flush_fallback_strips_memory_notes() -> None:
    """Even when the model emits ONLY a [MEMORY] note (no [SPEAK] block),
    the flush fallback must not speak the internal note."""
    layer = DialogueLayer()
    layer.process_token("[MEMORY]project: name = companion[/MEMORY]")
    # Force-close fallback: the raw buffer is treated as spoken, but the
    # [MEMORY] block is stripped first.
    assert layer.flush() == ""
