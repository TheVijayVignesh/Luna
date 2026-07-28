"""Tests for the Phase 6 memory system: `MemoryManager` + working memory.

Uses the in-memory store fakes so no database or embedder is required.
Covers the three layers (profile / episodic / working) and the
`build_turn_context` assembly.
"""

from __future__ import annotations

import pytest

from assistant.brain.types import SemanticChunk
from assistant.memory import (
    InMemoryEpisodicStore,
    InMemoryKnowledgeStore,
    InMemorySemanticStore,
    MemoryManager,
    WorkingMemoryStore,
)
from assistant.memory.extraction import MemoryNote


def _make_manager(**kwargs) -> MemoryManager:
    return MemoryManager(
        episodic=InMemoryEpisodicStore(),
        semantic=InMemorySemanticStore(),
        knowledge=InMemoryKnowledgeStore(),
        working=WorkingMemoryStore(timeout_s=5.0),
        **kwargs,
    )


@pytest.mark.asyncio
async def test_profile_fact_roundtrip():
    m = _make_manager()
    await m.set_profile_fact("user_name", "Alex")
    assert await m.get_profile_fact("user_name") == "Alex"


@pytest.mark.asyncio
async def test_profile_context_renders_facts():
    m = _make_manager()
    await m.set_profile_fact("user_name", "Alex")
    await m.set_profile_fact("hw", "M4 MacBook Pro", category="hardware")
    ctx = await m.profile_context()
    assert "user_name: Alex" in ctx
    assert "hw: M4 MacBook Pro" in ctx


@pytest.mark.asyncio
async def test_episodic_append_and_recent():
    m = _make_manager()
    await m.append_turn(
        session_id="s1",
        user_text="hello",
        assistant_text="hi there",
        turn_index=0,
    )
    await m.append_turn(
        session_id="s1",
        user_text="how are you",
        assistant_text="good",
        turn_index=1,
    )
    ctx = await m.episodic_context("s1", "hello")
    assert "hello" in ctx
    assert "hi there" in ctx


@pytest.mark.asyncio
async def test_semantic_related_retrieved():
    m = _make_manager()
    await m.semantic.upsert(SemanticChunk(
        text="The user loves the AI companion project",
        source="conversation",
        ts=__import__("datetime").datetime.now(),
    ))
    ctx = await m.episodic_context("s1", "companion")
    assert "companion project" in ctx


def test_working_memory_session_scoped():
    m = _make_manager()
    m.set_working("s1", "goal", "finish polish")
    assert m.get_working("s1", "goal") == "finish polish"
    # Other session does not see s1's working memory.
    assert m.get_working("s2", "goal") is None


def test_working_memory_cleared_on_expiry():
    m = _make_manager()
    m.set_working("s1", "goal", "finish polish")
    assert m.working_context("s1") != ""
    m.clear_working("s1")
    assert m.working_context("s1") == ""


def test_working_memory_snapshot_returns_typed_entries():
    m = _make_manager()
    m.set_working("s1", "topic", "memory system")
    entries = m.working.snapshot("s1")
    assert len(entries) == 1
    assert entries[0].key == "topic"
    assert entries[0].value == "memory system"


@pytest.mark.asyncio
async def test_build_turn_context_layers_all_memory():
    m = _make_manager()
    await m.set_profile_fact("user_name", "Alex")
    m.set_working("s1", "goal", "polish the assistant")
    await m.append_turn(
        session_id="s1", user_text="start the project",
        assistant_text="ok let's begin", turn_index=0,
    )
    ctx = await m.build_turn_context("s1", "how is the project going")
    assert ctx.startswith("[Memory context for this turn]")
    assert "user_name: Alex" in ctx
    assert "goal: polish the assistant" in ctx
    assert "Recent turns" in ctx


@pytest.mark.asyncio
async def test_build_turn_context_empty_when_nothing():
    m = _make_manager()
    assert await m.build_turn_context("s-new", "anything") == ""


@pytest.mark.asyncio
async def test_working_memory_auto_expires_with_timeout():
    m = _make_manager()
    from unittest.mock import patch

    with patch("assistant.memory.working.time.monotonic", return_value=100.0):
        m.set_working("s1", "goal", "x")
        m.set_working("s2", "other", "y")
    with patch("assistant.memory.working.time.monotonic", return_value=100.0 + 6.0):
        # Both s1 and s2 were last active at 100s; we're now at 106s (> 5s
        # timeout) → both dropped on the next access.
        assert m.get_working("s1", "goal") is None
        assert m.get_working("s2", "other") is None
        # A fresh touch at the "current" time stays alive.
        m.set_working("s3", "fresh", "y")
        assert m.get_working("s3", "fresh") == "y"


# ---------------------------------------------------------------------------
# Memory extraction — remember_notes
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_remember_notes_persists_accepted_facts():
    m = _make_manager()
    kept = await m.remember_notes([
        MemoryNote(category="user", key="name", value="Alex", confidence=0.95),
    ])
    assert kept == 1
    assert await m.get_profile_fact("name") == "Alex"


@pytest.mark.asyncio
async def test_remember_notes_rejects_noise():
    m = _make_manager()
    kept = await m.remember_notes([
        # Below the confidence floor → dropped.
        MemoryNote(category="user", key="name", value="Alex", confidence=0.2),
        # Unknown category → dropped.
        MemoryNote(category="gossip", key="x", value="y", confidence=0.9),
        # Trivial one-char value → dropped.
        MemoryNote(category="user", key="x", value="a", confidence=0.9),
    ])
    assert kept == 0
    assert await m.get_profile_fact("name") is None


@pytest.mark.asyncio
async def test_remember_notes_overwrites_by_key():
    m = _make_manager()
    await m.remember_notes([
        MemoryNote(category="preferences", key="voice", value="calm", confidence=0.9)
    ])
    await m.remember_notes([
        MemoryNote(category="preferences", key="voice", value="warm", confidence=0.9)
    ])
    assert await m.get_profile_fact("voice") == "warm"


# ---------------------------------------------------------------------------
# Semantic indexing + relevance floor
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_append_turn_indexes_semantic_store():
    m = _make_manager()
    await m.append_turn(
        session_id="s1",
        user_text="I love the companion project",
        assistant_text="[SPEAK]Me too.[/SPEAK] [MEMORY]project: name = companion[/MEMORY]",
        turn_index=0,
    )
    ctx = await m.episodic_context("s1", "companion project")
    # The exchange is now findable semantically (not just via recent turns).
    assert "companion project" in ctx


@pytest.mark.asyncio
async def test_semantic_relevance_threshold_filters_unrelated():
    m = _make_manager(semantic_relevance=0.6)
    await m.semantic.upsert(SemanticChunk(
        text="The user loves the AI companion project",
        source="conversation",
        ts=__import__("datetime").datetime.now(),
    ))
    await m.semantic.upsert(SemanticChunk(
        text="The weather forecast for tomorrow is sunny with a high of 22",
        source="conversation",
        ts=__import__("datetime").datetime.now(),
    ))
    # "companion" matches the first chunk strongly; the weather chunk shares
    # no words and is filtered by the relevance floor.
    ctx = await m.episodic_context("s1", "companion")
    assert "companion project" in ctx
    assert "weather forecast" not in ctx


@pytest.mark.asyncio
async def test_build_turn_context_capped_length():
    m = _make_manager()
    await m.set_profile_fact("user_name", "Alex")
    await m.set_profile_fact("hw", "M4 MacBook Pro", category="hardware")
    long = "word " * 2000
    m.set_working("s1", "goal", long)
    ctx = await m.build_turn_context("s1", "hi")
    # The context is capped so unrelated memory can never flood the prompt.
    assert len(ctx) <= 1400
