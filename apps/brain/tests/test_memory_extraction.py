"""Tests for memory extraction — parsing `[MEMORY]` notes from the raw
stream, and stripping them so they can never reach the spoken output."""

from __future__ import annotations

from assistant.memory.extraction import (
    MemoryNote,
    extract_memory_notes,
    strip_memory_notes,
)


def test_parses_valid_note() -> None:
    notes = extract_memory_notes(
        "[MEMORY]user: name = Alex | confidence=0.95[/MEMORY]"
    )
    assert len(notes) == 1
    assert notes[0].category == "user"
    assert notes[0].key == "name"
    assert notes[0].value == "Alex"
    assert notes[0].confidence == 0.95


def test_confidence_defaults_to_one() -> None:
    notes = extract_memory_notes("[MEMORY]preferences: voice = warm[/MEMORY]")
    assert notes[0].confidence == 1.0


def test_parses_multiple_notes_and_surrounding_text() -> None:
    text = (
        "I'll remember that. "
        "[MEMORY]project: name = assistant polish[/MEMORY] "
        "[SPEAK]Got it.[/SPEAK] "
        "[MEMORY]coding_style: tabs = spaces[/MEMORY]"
    )
    notes = extract_memory_notes(text)
    assert len(notes) == 2
    assert notes[0].category == "project"
    assert notes[1].key == "tabs"


def test_parses_compound_block_with_multiple_facts() -> None:
    """The model may pack several facts into ONE [MEMORY] block, joined by
    `|`, with a single trailing confidence. Each fact becomes a note."""
    notes = extract_memory_notes(
        "[MEMORY]user: name = Alex | preferences: style = tabs | "
        "confidence=0.95[/MEMORY]"
    )
    assert len(notes) == 2
    assert notes[0] == MemoryNote("user", "name", "Alex", 0.95)
    assert notes[1] == MemoryNote("preferences", "style", "tabs", 0.95)


def test_rejects_unknown_category() -> None:
    notes = extract_memory_notes("[MEMORY]nonsense: x = y[/MEMORY]")
    assert notes == []


def test_rejects_malformed_note() -> None:
    # Missing '=' → rejected.
    assert extract_memory_notes("[MEMORY]user: just text[/MEMORY]") == []
    # No ':' separator → rejected.
    assert extract_memory_notes("[MEMORY]no separator[/MEMORY]") == []
    # Confidence out of range → rejected.
    assert extract_memory_notes("[MEMORY]user: name = Alex | confidence=7[/MEMORY]") == []


def test_lenient_unknown_segment_keeps_fact() -> None:
    # A junk `|`-segment (not `confidence=`) is ignored, not fatal: the
    # model's loose formatting must not lose a real fact.
    notes = extract_memory_notes("[MEMORY]user: name = Alex | conf=0.5[/MEMORY]")
    assert len(notes) == 1
    assert notes[0].key == "name"
    assert notes[0].confidence == 1.0


def test_rejects_oversized_value() -> None:
    notes = extract_memory_notes(
        f"[MEMORY]user: name = {'x' * 600}[/MEMORY]"
    )
    assert notes == []


def test_empty_input_returns_empty() -> None:
    assert extract_memory_notes("") == []
    assert extract_memory_notes("just normal text [SPEAK]hi[/SPEAK]") == []


def test_strip_memory_notes_removes_blocks() -> None:
    text = (
        "[MEMORY]preferences: voice = warm[/MEMORY]"
        "[SPEAK]Got it.[/SPEAK]"
        "[MEMORY]project: name = x[/MEMORY]"
    )
    assert strip_memory_notes(text) == "[SPEAK]Got it.[/SPEAK]"


def test_strip_memory_notes_multiline() -> None:
    text = "[MEMORY]project:\nname = x[/MEMORY]Done."
    assert strip_memory_notes(text) == "Done."
