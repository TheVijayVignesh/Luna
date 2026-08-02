"""Memory extraction — durable-fact discovery from conversation output.

The reasoning model is instructed (via the persona's Memory layer) to emit
internal `[MEMORY]` notes alongside its spoken reply:

    [MEMORY]category: key = value | confidence=0.9[/MEMORY]

These notes are never spoken (the dialogue layer strips them) and never
passed to the user. This module parses them out of the raw stream so the
orchestrator can persist the durable facts through `MemoryManager`.

What counts as a note is enforced twice: the persona prompt tells the model
what SHOULD and SHOULD NOT be remembered, and `MemoryManager.remember_notes`
applies a hard allowlist (category + confidence floor + sane length) so
transient noise can never become a durable profile fact. The parser itself
is deliberately permissive — filtering happens downstream, not here.
"""

from __future__ import annotations

import re
from dataclasses import dataclass

_NOTE_RE = re.compile(r"\[MEMORY\](.*?)\[/MEMORY\]", re.DOTALL)
_STRIP_RE = re.compile(r"\[MEMORY\].*?\[/MEMORY\]", re.DOTALL)

# KnowledgeFact.category literal, mirrored here to stay import-light.
VALID_CATEGORIES = frozenset(
    {"user", "hardware", "software", "preferences", "project", "coding_style", "misc"}
)

_MAX_KEY_LEN = 64
_MAX_VALUE_LEN = 512


@dataclass(frozen=True)
class MemoryNote:
    """One parsed `[MEMORY]` note: a candidate durable fact."""

    category: str
    key: str
    value: str
    confidence: float


def extract_memory_notes(text: str) -> list[MemoryNote]:
    """Parse every `[MEMORY]...[/MEMORY]` note from `text`.

    A block is a `|`-separated list of `category: key = value` facts with
    an optional trailing `confidence=N`:

        [MEMORY]user: name = Alex | confidence=0.95[/MEMORY]
        [MEMORY]user: name = Alex | preferences: style = tabs | confidence=0.95[/MEMORY]

    A single block may describe several facts — each becomes a separate
    `MemoryNote`. Confidence defaults to 1.0 when absent. Returns [] for
    malformed blocks — a parse failure must never crash a turn.
    """
    if not text:
        return []
    notes: list[MemoryNote] = []
    for match in _NOTE_RE.finditer(text):
        notes.extend(_parse_block(match.group(1)))
    return notes


def strip_memory_notes(text: str) -> str:
    """Remove every `[MEMORY]` block from `text`.

    Used by the dialogue layer so an internal note can never leak into the
    spoken stream (especially via the no-[SPEAK] fallback).
    """
    return _STRIP_RE.sub("", text) if text else text


def _parse_block(body: str) -> list[MemoryNote]:
    confidence = 1.0
    fact_segments: list[str] = []
    for segment in body.split("|"):
        segment = segment.strip()
        if segment.startswith("confidence="):
            parsed = _parse_confidence(segment)
            if parsed is None:
                return []
            confidence = parsed
        elif segment:
            fact_segments.append(segment)
    notes: list[MemoryNote] = []
    for segment in fact_segments:
        note = _parse_fact_segment(segment, confidence)
        if note is not None:
            notes.append(note)
    return notes


def _parse_fact_segment(segment: str, confidence: float) -> MemoryNote | None:
    if ":" not in segment or "=" not in segment:
        return None
    category_raw, rest = segment.split(":", 1)
    category = category_raw.strip()
    if category not in VALID_CATEGORIES:
        return None
    key, sep, value = rest.partition("=")
    key = key.strip()
    value = value.strip()
    if not sep or not key or not value:
        return None
    if len(key) > _MAX_KEY_LEN or len(value) > _MAX_VALUE_LEN:
        return None
    if any(c in value for c in ("[SPEAK]", "[/SPEAK]")):
        return None
    return MemoryNote(category=category, key=key, value=value, confidence=confidence)


def _parse_confidence(fragment: str) -> float | None:
    try:
        value = float(fragment[len("confidence="):].strip())
    except ValueError:
        return None
    if value < 0.0 or value > 1.0:
        return None
    return value
