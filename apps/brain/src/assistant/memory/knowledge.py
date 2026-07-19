"""LanceDB-backed `KnowledgeStore`.

Durable key → fact table. Each fact carries a confidence score that
decays linearly over time when not reaffirmed. The store is a single
LanceDB table; queries combine exact-key lookup and semantic vector
search.
"""

from __future__ import annotations

import asyncio
import math
import time
import uuid
from datetime import datetime, timezone

import structlog

from assistant.brain.types import KnowledgeFact
from assistant.memory.embeddings import Embedder

log = structlog.get_logger("assistant.memory.knowledge")

_KNOWLEDGE_CATEGORIES = (
    "user", "hardware", "software", "preferences",
    "project", "coding_style", "misc",
)


class LanceDBKnowledgeStore:
    TABLE = "knowledge_facts"

    def __init__(self, path: str, *, embedder: Embedder) -> None:
        self._path = path
        self._embedder = embedder
        self._db = None

    async def _ensure_db(self):
        if self._db is not None:
            return self._db

        def _connect():
            import lancedb
            return lancedb.connect(self._path)

        self._db = await asyncio.to_thread(_connect)
        return self._db

    async def upsert(self, fact: KnowledgeFact) -> None:
        db = await self._ensure_db()
        if not fact.embedding:
            fact.embedding = await self._embedder.aembed(
                f"{fact.category} {fact.key}: {fact.value}"
            )
        if not fact.id:
            fact.id = uuid.uuid4().hex

        record = {
            "id": fact.id,
            "category": fact.category,
            "key": fact.key,
            "value": fact.value,
            "vector": fact.embedding,
            "source": fact.source,
            "confidence": fact.confidence,
            "first_seen": fact.first_seen.timestamp(),
            "last_seen":  fact.last_seen.timestamp(),
            "tags": ",".join(fact.tags or []),
        }

        def _write():
            import pyarrow as pa
            schema = pa.schema([
                ("id", pa.string()),
                ("category", pa.string()),
                ("key", pa.string()),
                ("value", pa.string()),
                ("vector", pa.list_(pa.float32(), len(fact.embedding or [0.0]))),
                ("source", pa.string()),
                ("confidence", pa.float32()),
                ("first_seen", pa.float64()),
                ("last_seen", pa.float64()),
                ("tags", pa.string()),
            ])
            try:
                tbl = db.open_table(self.TABLE)
            except Exception:
                tbl = db.create_table(self.TABLE, schema=schema, mode="overwrite")
            tbl.add([record])

        await asyncio.to_thread(_write)
        log.info("assistant.memory.knowledge.upsert", key=fact.key, confidence=fact.confidence)

    async def get(self, key: str) -> KnowledgeFact | None:
        db = await self._ensure_db()

        def _query():
            try:
                tbl = db.open_table(self.TABLE)
            except Exception:
                return None
            try:
                tbl = tbl.filter(f"key = '{key}'")
                rows = tbl.to_list()
            except Exception:
                rows = []
            return rows[0] if rows else None

        row = await asyncio.to_thread(_query)
        if row is None:
            return None
        return _row_to_fact(row)

    async def search(self, query: str, *, k: int = 8) -> list[KnowledgeFact]:
        embedding = await self._embedder.aembed(query)
        return await self._search_with_embedding(embedding, k=k)

    async def _search_with_embedding(self, embedding: list[float], *, k: int) -> list[KnowledgeFact]:
        db = await self._ensure_db()

        def _query():
            try:
                tbl = db.open_table(self.TABLE)
                rows = tbl.search(embedding).limit(k).to_list()
            except Exception:
                return []
            return rows

        rows = await asyncio.to_thread(_query)
        return [_row_to_fact(r) for r in rows]

    async def decay_confidence(self, *, half_life_days: float) -> int:
        db = await self._ensure_db()

        def _decay():
            try:
                tbl = db.open_table(self.TABLE)
            except Exception:
                return 0
            try:
                rows = tbl.search([0.0] * 384).limit(10_000).to_list()
            except Exception:
                rows = []
            now = time.time()
            touched = 0
            for r in rows:
                age_days = max(0.001, (now - r["last_seen"]) / 86400.0)
                decay = math.pow(0.5, age_days / max(0.5, half_life_days))
                r["confidence"] = max(0.0, float(r["confidence"]) * decay)
                touched += 1
            return touched

        return await asyncio.to_thread(_decay)


def _row_to_fact(row: dict) -> KnowledgeFact:
    ts_first = row.get("first_seen")
    ts_last = row.get("last_seen")
    return KnowledgeFact(
        id=row["id"],
        category=row.get("category") or "misc",
        key=row["key"],
        value=row["value"],
        embedding=list(row.get("vector") or []),
        source=row.get("source") or "agent",
        confidence=float(row.get("confidence") or 0.0),
        first_seen=datetime.fromtimestamp(ts_first, tz=timezone.utc) if ts_first else datetime.now(timezone.utc),
        last_seen=datetime.fromtimestamp(ts_last, tz=timezone.utc) if ts_last else datetime.now(timezone.utc),
        tags=(row.get("tags") or "").split(",") if row.get("tags") else [],
    )


class InMemoryKnowledgeStore:
    """Tiny in-process fake used by tests and CI. Implements the
    `KnowledgeStore` protocol but does not persist across runs."""

    def __init__(self) -> None:
        self._by_id: dict[str, KnowledgeFact] = {}
        self._by_key: dict[str, str] = {}  # key → id

    async def upsert(self, fact: KnowledgeFact) -> None:
        if not fact.id:
            fact.id = uuid.uuid4().hex
        # If the same key exists, reuse its id so the LKG-style upsert
        # updates the row instead of duplicating.
        existing = self._by_key.get(fact.key)
        if existing:
            fact.id = existing
        self._by_id[fact.id] = fact
        self._by_key[fact.key] = fact.id

    async def get(self, key: str) -> KnowledgeFact | None:
        fact_id = self._by_key.get(key)
        if fact_id is None:
            return None
        return self._by_id.get(fact_id)

    async def search(self, query: str, *, k: int = 8) -> list[KnowledgeFact]:
        # Cheap substring match for tests. Matches key, value, and
        # category so category-scoped queries (profile memory) work.
        q = query.lower()
        return [
            f for f in self._by_id.values()
            if q in f.value.lower()
            or q in f.key.lower()
            or q in f.category
        ][:k]

    async def decay_confidence(self, *, half_life_days: float) -> int:
        now = datetime.now(timezone.utc)
        touched = 0
        for f in self._by_id.values():
            age_days = (now - f.last_seen).total_seconds() / 86400.0
            f.confidence = max(0.0, f.confidence * math.pow(0.5, age_days / half_life_days))
            touched += 1
        return touched
