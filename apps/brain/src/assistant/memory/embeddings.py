"""Embedding helper.

Wraps `sentence-transformers`'s `bge-small-en-v1.5` (33 M params, MIT)
for the `SemanticStore` and `KnowledgeStore` adapters. The model is
loaded lazily on first use; tests can inject a fake provider that
returns deterministic vectors.
"""

from __future__ import annotations

from typing import Protocol

import structlog

log = structlog.get_logger("assistant.memory.embeddings")


class Embedder(Protocol):
    """Sync-or-async embedding provider."""

    name: str

    def embed(self, text: str) -> list[float]:
        ...

    async def aembed(self, text: str) -> list[float]:
        """Default implementation delegates to `embed` for sync providers."""
        ...


class HashingEmbedder:
    """Deterministic 384-dim embedding for tests.

    Uses SHA-256 of the input split into 32-bit chunks; the resulting
    vector is L2-normalised. No ML model is loaded, so tests stay fast
    and deterministic.
    """

    name = "HashingEmbedder"
    DIM = 384

    def embed(self, text: str) -> list[float]:
        import hashlib

        digest = hashlib.sha512(text.encode("utf-8")).digest()
        # Stretch the digest into 384 floats.
        out = [0.0] * self.DIM
        for i in range(self.DIM):
            byte = digest[i % len(digest)]
            out[i] = (byte / 255.0) * 2.0 - 1.0
        # L2-normalise.
        norm = sum(x * x for x in out) ** 0.5 or 1.0
        return [x / norm for x in out]

    async def aembed(self, text: str) -> list[float]:
        return self.embed(text)


class BgeSmallEmbedder:
    """`sentence-transformers`'s `bge-small-en-v1.5` wrapper.

    The model is loaded on first call to `embed`/`aembed`. Lazy loading
    keeps the brain import-clean when the model isn't yet downloaded.
    """

    name = "BgeSmallEmbedder"
    DIM = 384
    MODEL_NAME = "BAAI/bge-small-en-v1.5"

    def __init__(self) -> None:
        self._model = None  # SentenceTransformer instance

    def _ensure_model(self):
        if self._model is None:
            from sentence_transformers import SentenceTransformer
            self._model = SentenceTransformer(self.MODEL_NAME)
            log.info(
                "assistant.memory.embeddings.bge_loaded",
                model=self.MODEL_NAME,
            )
        return self._model

    def embed(self, text: str) -> list[float]:
        m = self._ensure_model()
        vec = m.encode(text, normalize_embeddings=True)
        return [float(x) for x in vec.tolist()]

    def warmup(self) -> None:
        """Force-load the model. Called at boot so the first turn's
        memory lookup isn't dominated by a one-time model load."""
        self._ensure_model()
        self.embed("warmup")

    async def aembed(self, text: str) -> list[float]:
        import asyncio

        return await asyncio.to_thread(self.embed, text)
