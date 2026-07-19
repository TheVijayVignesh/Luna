"""LanceDB-backed `SemanticStore`.

Conversations are chunked into ~800-character segments, embedded via
the configured `Embedder`, and indexed in a single LanceDB table. The
`search()` method returns the top-k by cosine similarity.
"""

from __future__ import annotations

import asyncio
import time
import uuid
from datetime import UTC, datetime

import structlog

from assistant.brain.types import SemanticChunk
from assistant.memory.embeddings import Embedder

log = structlog.get_logger("assistant.memory.semantic")


class LanceDBSemanticStore:
    """Vector + metadata index of conversation chunks."""

    TABLE = "semantic_chunks"
    VECTOR_DIM = 384

    def __init__(self, path: str, *, embedder: Embedder) -> None:
        self._path = path
        self._embedder = embedder
        self._db = None  # lancedb.LanceDB instance

    async def _ensure_db(self):
        if self._db is not None:
            return self._db
        try:
            import lancedb  # noqa: F401  (verified import)
        except ImportError as exc:  # pragma: no cover
            raise RuntimeError("lancedb is required for the semantic store") from exc

        def _connect() -> object:  # type: ignore[type-arg]
            import lancedb
            return lancedb.connect(self._path)

        self._db = await asyncio.to_thread(_connect)
        return self._db

    async def upsert(self, chunk: SemanticChunk) -> None:
        db = await self._ensure_db()
        text = chunk.text
        embedding = chunk.embedding
        if not embedding:
            embedding = await self._embedder.aembed(text)
        if chunk.id in (None, ""):
            chunk.id = uuid.uuid4().hex

        record = {
            "id": chunk.id,
            "text": text,
            "vector": embedding,
            "source": chunk.source,
            "ts": chunk.ts.timestamp() if isinstance(chunk.ts, datetime) else time.time(),
            "session_id": chunk.session_id or "",
            "tags": ",".join(chunk.tags or []),
        }

        def _write():
            import pyarrow as pa  # noqa: F401  (Lance brings it in)
            tbl = db.open_table(self.TABLE)
            tbl.add([record])

        try:
            await asyncio.to_thread(_write)
        except Exception:
            # First insert: table doesn't exist yet — create it via add().
            def _create_and_write():
                import pyarrow as pa
                schema = pa.schema([
                    ("id", pa.string()),
                    ("text", pa.string()),
                    ("vector", pa.list_(pa.float32(), self.VECTOR_DIM)),
                    ("source", pa.string()),
                    ("ts", pa.float64()),
                    ("session_id", pa.string()),
                    ("tags", pa.string()),
                ])
                tbl = db.create_table(self.TABLE, schema=schema, mode="overwrite")
                tbl.add([record])

            await asyncio.to_thread(_create_and_write)

    async def search(
        self, query: str, *, k: int = 8, min_score: float = 0.0
    ) -> list[SemanticChunk]:
        embedding = await self._embedder.aembed(query)
        return await self.search_with_embedding(embedding, k=k, min_score=min_score)

    async def search_with_embedding(
        self,
        embedding: list[float],
        *,
        k: int = 8,
        min_score: float = 0.0,
    ) -> list[SemanticChunk]:
        db = await self._ensure_db()

        def _query() -> list[dict]:
            tbl = db.open_table(self.TABLE)
            try:
                rows = tbl.search(embedding).limit(k).to_list()
            except Exception:  # pragma: no cover - empty table
                return []
            return rows

        rows = await asyncio.to_thread(_query)
        # Relevance floor: the index metric is engine-specific, so we compute
        # cosine similarity explicitly against the stored vectors and drop
        # anything below `min_score`. `min_score=0` disables the filter.
        if min_score > 0.0:
            rows = [
                r for r in rows
                if _cosine_similarity(embedding, list(r.get("vector") or [])) >= min_score
            ]
        return [
            SemanticChunk(
                id=r["id"],
                text=r["text"],
                embedding=list(r.get("vector", [])),
                source=r["source"],
                ts=datetime.fromtimestamp(r["ts"], tz=UTC),
                session_id=r.get("session_id") or None,
                tags=(r.get("tags") or "").split(",") if r.get("tags") else [],
            )
            for r in rows
        ]


class InMemorySemanticStore:
    """In-memory `SemanticStore` — tests / minimal boots.

    Stores chunks in a list and ranks `search` by a naive character
    overlap heuristic so behaviour is deterministic without an embedder.
    """

    def __init__(self) -> None:
        self._chunks: list[SemanticChunk] = []

    async def upsert(self, chunk: SemanticChunk) -> None:
        if chunk.id in (None, ""):
            chunk.id = uuid.uuid4().hex
        self._chunks.append(chunk)

    async def search(
        self, query: str, *, k: int = 8, min_score: float = 0.0
    ) -> list[SemanticChunk]:
        q = query.lower()

        def _score(c: SemanticChunk) -> float:
            text = c.text.lower()
            # Count query words present in the chunk — a cheap relevance
            # proxy. Exact substring match ranks highest.
            if q in text:
                return 2.0 + len(text) / 100_000.0
            words = [w for w in q.split() if w]
            if not words:
                return 0.0
            hits = sum(1 for w in words if w in text)
            return hits / len(words)

        ranked = sorted(self._chunks, key=_score, reverse=True)
        if min_score > 0.0:
            ranked = [c for c in ranked if _score(c) >= min_score]
        return ranked[:k]

    async def search_with_embedding(
        self, embedding: list[float], *, k: int = 8, min_score: float = 0.0
    ) -> list[SemanticChunk]:
        # The fake has no query text to score against (embeddings are
        # opaque), so it returns the stored chunks. `min_score` is accepted
        # for protocol parity and ignored here.
        return self._chunks[:k]


def _cosine_similarity(a: list[float], b: list[float]) -> float:
    if not a or not b or len(a) != len(b):
        return 0.0
    dot = sum(x * y for x, y in zip(a, b, strict=False))
    na = sum(x * x for x in a) ** 0.5 or 1.0
    nb = sum(y * y for y in b) ** 0.5 or 1.0
    return dot / (na * nb)
