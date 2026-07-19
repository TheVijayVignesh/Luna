"""Memory subsystem tests."""

from __future__ import annotations

import asyncio
import json
import math
import tempfile
import uuid
from datetime import datetime, timedelta, timezone
from pathlib import Path

import pytest

from assistant.brain.types import EpisodicTurn, KnowledgeFact
from assistant.memory.embeddings import HashingEmbedder
from assistant.memory.episodic import SQLiteEpisodicStore
from assistant.memory.knowledge import InMemoryKnowledgeStore
from assistant.memory.types import MemoryStores


# -- episodic -------------------------------------------------------------


@pytest.mark.asyncio
async def test_sqlite_episodic_store_round_trips_turns():
    with tempfile.TemporaryDirectory() as tmp:
        store = SQLiteEpisodicStore(str(Path(tmp) / "episodic.db"))
        sid = "sess-" + uuid.uuid4().hex[:8]
        for i in range(5):
            await store.append(
                EpisodicTurn(
                    id=f"turn-{i}",
                    session_id=sid,
                    turn_index=i,
                    role="user",
                    content=f"hello {i}",
                    timestamp=datetime.now(timezone.utc),
                )
            )
        last_three = await store.last_n(sid, 3)
        assert [t.turn_index for t in last_three] == [2, 3, 4]
        assert all(t.role == "user" for t in last_three)
        recent = await store.recent(limit=10)
        assert len(recent) == 5
        assert recent[0].turn_index in {0, 1, 2, 3, 4}
        await store.close()


@pytest.mark.asyncio
async def test_sqlite_episodic_serialises_tool_calls():
    with tempfile.TemporaryDirectory() as tmp:
        store = SQLiteEpisodicStore(str(Path(tmp) / "episodic.db"))
        sid = "sess-tool"
        tool_calls = [{"id": "tc1", "name": "read_file", "input": {"path": "/etc"}}]
        tool_results = [{"tool_use_id": "tc1", "content": "ok", "is_error": False}]
        turn = EpisodicTurn(
            id="t", session_id=sid, turn_index=0, role="assistant",
            content="done", tool_calls=tool_calls, tool_results=tool_results,
            timestamp=datetime.now(timezone.utc),
        )
        await store.append(turn)
        back = (await store.last_n(sid, 1))[0]
        assert back.tool_calls == tool_calls
        assert back.tool_results == tool_results
        await store.close()


# -- knowledge (in-memory) ------------------------------------------------


@pytest.mark.asyncio
async def test_in_memory_knowledge_upsert_and_get():
    store = InMemoryKnowledgeStore()
    f1 = KnowledgeFact(
        id="",
        category="preferences",
        key="ui.theme",
        value="dark",
        source="wizard",
        confidence=1.0,
        first_seen=datetime.now(timezone.utc),
        last_seen=datetime.now(timezone.utc),
    )
    await store.upsert(f1)
    back = await store.get("ui.theme")
    assert back is not None
    assert back.value == "dark"


@pytest.mark.asyncio
async def test_in_memory_knowledge_decay_reduces_confidence():
    store = InMemoryKnowledgeStore()
    long_ago = datetime.now(timezone.utc) - timedelta(days=30)
    await store.upsert(
        KnowledgeFact(
            id="",
            category="hardware",
            key="ram.gb",
            value="32",
            source="wizard",
            confidence=1.0,
            first_seen=long_ago,
            last_seen=long_ago,
        )
    )
    await store.decay_confidence(half_life_days=14.0)
    f = await store.get("ram.gb")
    assert f is not None
    # 30-day-old fact with 14-day half-life → halved twice → ~0.25.
    assert 0.20 < f.confidence < 0.30, f.confidence


# -- embeddings (deterministic) ------------------------------------------


def test_hashing_embedder_is_deterministic():
    e1 = HashingEmbedder()
    v1 = e1.embed("hello world")
    v2 = e1.embed("hello world")
    assert v1 == v2
    assert len(v1) == HashingEmbedder.DIM
    # Different text → different vector.
    v3 = e1.embed("hello mars")
    assert v1 != v3


def test_hashing_embedder_unit_normalised():
    e = HashingEmbedder()
    v = e.embed("normalise me")
    norm = math.sqrt(sum(x * x for x in v))
    assert abs(norm - 1.0) < 1e-6


# -- MemoryStores composition ---------------------------------------------


@pytest.mark.asyncio
async def test_memory_stores_close_invokes_each():
    """`MemoryStores.close()` must call `.close()` on every member so aiosqlite
    connections get released cleanly."""

    closed: list[str] = []

    class FlagClose:
        def __init__(self, name: str) -> None:
            self.name = name

        async def close(self) -> None:
            closed.append(self.name)

    s1 = FlagClose("episodic")
    s2 = FlagClose("semantic")
    s3 = FlagClose("knowledge")
    stores = MemoryStores(episodic=s1, semantic=s2, knowledge=s3)  # type: ignore[arg-type]
    await stores.close()
    assert closed == ["episodic", "semantic", "knowledge"]


@pytest.mark.asyncio
async def test_memory_stores_with_in_memory_knowledge_round_trip():
    """Smoke: Wire InMemoryKnowledgeStore behind the container, round-trip
    a fact, and read it back through `get()`. The brain code only ever
    touches `MemoryStores`, not the concrete implementations."""

    k = InMemoryKnowledgeStore()
    stores = MemoryStores(
        episodic=_NoopEpisodic(),  # type: ignore[arg-type]
        semantic=_NoopSemantic(),  # type: ignore[arg-type]
        knowledge=k,
    )
    await k.upsert(
        KnowledgeFact(
            id="",
            category="user",
            key="user.name",
            value="vijay",
            source="wizard",
            confidence=1.0,
            first_seen=datetime.now(timezone.utc),
            last_seen=datetime.now(timezone.utc),
        )
    )
    f = await stores.knowledge.get("user.name")
    assert f is not None and f.value == "vijay"


# -- helpers --------------------------------------------------------------


class _NoopEpisodic:
    name = "noop"
    async def append(self, turn):  # pragma: no cover
        pass
    async def last_n(self, session_id, n):  # pragma: no cover
        return []
    async def recent(self, limit):  # pragma: no cover
        return []


class _NoopSemantic:
    name = "noop"
    async def upsert(self, chunk):  # pragma: no cover
        pass
    async def search(self, query, *, k=8, min_score=0.0):  # pragma: no cover
        return []
    async def search_with_embedding(self, embedding, *, k=8, min_score=0.0):  # pragma: no cover
        return []
