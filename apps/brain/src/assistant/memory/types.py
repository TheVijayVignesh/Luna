"""Storage protocols for the brain's three memory stores.

These protocols give the rest of the brain (orchestrator, hooks, MCP
tools) a stable interface independent of the underlying engine.
Concrete implementations live in:

* `apps/brain/src/assistant/memory/episodic.py`  (SQLite via aiosqlite)
* `apps/brain/src/assistant/memory/semantic.py`   (LanceDB + bge-small embeddings)
* `apps/brain/src/assistant/memory/knowledge.py`  (LanceDB table for facts)

`MemoryStores` composes them so the brain's only handle is a single
container. Tests use in-memory fakes that implement the same
protocols — no database dependency required.
"""

from __future__ import annotations

from typing import Any, Protocol

from assistant.brain.types import EpisodicTurn, KnowledgeFact, SemanticChunk


class EpisodicStore(Protocol):
    """Append-only record of recent turns per session.

    Used by `BrainSession` to keep a 5-second rolling window for
    crash-recovery, and by the agent loop for short-term context."""

    async def append(self, turn: EpisodicTurn) -> None: ...

    async def last_n(self, session_id: str, n: int) -> list[EpisodicTurn]: ...

    async def recent(self, limit: int) -> list[EpisodicTurn]: ...


class SemanticStore(Protocol):
    """Vector store of conversation chunks, embeddings,
    and optional tagging."""

    async def upsert(self, chunk: SemanticChunk) -> None: ...

    async def search(
        self, query: str, *, k: int = 8, min_score: float = 0.0
    ) -> list[SemanticChunk]: ...

    async def search_with_embedding(
        self, embedding: list[float], *, k: int = 8, min_score: float = 0.0
    ) -> list[SemanticChunk]: ...


class KnowledgeStore(Protocol):
    """Durable key → fact store with confidence decay."""

    async def upsert(self, fact: KnowledgeFact) -> None: ...

    async def get(self, key: str) -> KnowledgeFact | None: ...

    async def search(self, query: str, *, k: int = 8) -> list[KnowledgeFact]: ...

    async def decay_confidence(self, *, half_life_days: float) -> int:
        """Decay confidence on every fact; returns number of facts touched."""


class MemoryStores:
    """Single handle the rest of the brain uses; bundles the three stores."""

    def __init__(
        self,
        *,
        episodic: EpisodicStore,
        semantic: SemanticStore,
        knowledge: KnowledgeStore,
        working: Any | None = None,
    ) -> None:
        self.episodic = episodic
        self.semantic = semantic
        self.knowledge = knowledge
        # Working memory is optional (session-scoped, in-memory). It is
        # kept out of the strict Protocol bundle so existing tests/fakes
        # that build MemoryStores with only the durable stores keep working.
        self.working = working

    async def close(self) -> None:
        for store in (self.episodic, self.semantic, self.knowledge, self.working):
            if store is None:
                continue
            close = getattr(store, "close", None)
            if callable(close):
                result = close()
                if hasattr(result, "__await__"):
                    await result
