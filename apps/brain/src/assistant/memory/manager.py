"""MemoryManager — the single facade over the assistant's memory layers.

This is the *only* entry point the reasoning pipeline (orchestrator,
hooks) uses to read and write memory. It composes three independent
layers behind one stable interface:

1. **Profile memory** — durable long-term facts about the user
   (name, hardware, preferences, coding style, projects). Backed by the
   `KnowledgeStore`; persists indefinitely until explicitly modified.

2. **Episodic memory** — conversation history. Backed by the
   `EpisodicStore` (recent turns per session) plus the `SemanticStore`
   (relevant, embedding-ranked memories). We retrieve *relevant* memory,
   never blindly inject the whole history. Turns are also chunked and
   indexed into the semantic store on write, so cross-session retrieval
   has something to find.

3. **Working memory** — temporary, session-scoped context (current
   goal, recent topic). Backed by `WorkingMemoryStore`; cleared when the
   conversation session expires.

The manager also owns **memory extraction** (`remember_notes`): the
reasoning model emits internal `[MEMORY]` notes (parsed by
`assistant.memory.extraction`), and this facade filters them against a
hard allowlist (category + confidence floor + length) before persisting
them as durable profile facts. Transient noise can never become a fact.

The manager stays completely independent of the reasoning provider: it
exposes typed reads/writes and one `build_turn_context()` helper that
renders whatever was retrieved into the prompt prefix. Nothing here
imports MiniMax, PydanticAI, or any backend.
"""

from __future__ import annotations

from datetime import UTC, datetime
from typing import Any

import structlog

from assistant.brain.types import (
    EpisodicTurn,
    KnowledgeFact,
    SemanticChunk,
)
from assistant.memory.extraction import MemoryNote
from assistant.memory.types import EpisodicStore, KnowledgeStore, SemanticStore
from assistant.memory.working import WorkingMemoryStore

log = structlog.get_logger("assistant.memory.manager")

# Profile memory categories — the durable "about the user" facts.
_PROFILE_CATEGORIES = (
    "user",
    "hardware",
    "software",
    "preferences",
    "project",
    "coding_style",
)

# Hard allowlist for extracted notes (mirrors the KnowledgeFact category
# literal). A note in any other category is dropped.
_NOTE_CATEGORIES = frozenset(
    {"user", "hardware", "software", "preferences", "project", "coding_style", "misc"}
)

_SEMANTIC_CHUNK_CHARS = 800
_MAX_CONTEXT_CHARS = 1400


class MemoryManager:
    """Facade over profile / episodic / working memory."""

    def __init__(
        self,
        *,
        episodic: EpisodicStore,
        semantic: SemanticStore,
        knowledge: KnowledgeStore,
        working: WorkingMemoryStore,
        episodic_n: int = 10,
        semantic_top_k: int = 8,
        knowledge_top_k: int = 8,
        semantic_relevance: float = 0.35,
        memory_confidence: float = 0.6,
    ) -> None:
        self._episodic = episodic
        self._semantic = semantic
        self._knowledge = knowledge
        self._working = working
        self._episodic_n = episodic_n
        self._semantic_top_k = semantic_top_k
        self._knowledge_top_k = knowledge_top_k
        self._semantic_relevance = semantic_relevance
        self._memory_confidence = memory_confidence
        # Public read-only access to the underlying stores (used by tests
        # and future memory tooling).
        self.episodic = episodic
        self.semantic = semantic
        self.knowledge = knowledge
        self.working = working

    # ------------------------------------------------------------------
    # Profile memory (durable user facts)
    # ------------------------------------------------------------------

    async def set_profile_fact(
        self,
        key: str,
        value: str,
        *,
        category: str = "user",
        source: str = "agent",
        confidence: float = 1.0,
    ) -> None:
        """Upsert a durable profile fact (e.g. user_name, hw, preference)."""
        fact = KnowledgeFact(
            id="",
            category=category,  # type: ignore[arg-type]
            key=key,
            value=value,
            source=source,  # type: ignore[arg-type]
            confidence=confidence,
            first_seen=datetime.now(UTC),
            last_seen=datetime.now(UTC),
        )
        try:
            await self._knowledge.upsert(fact)
        except Exception as exc:  # noqa: BLE001
            log.warning("assistant.memory.manager.profile.upsert_failed", error=str(exc))

    async def get_profile_fact(self, key: str) -> str | None:
        try:
            fact = await self._knowledge.get(key)
        except Exception as exc:  # noqa: BLE001
            log.warning("assistant.memory.manager.profile.get_failed", error=str(exc))
            return None
        return fact.value if fact else None

    async def profile_context(self) -> str:
        """Render durable profile facts into a compact prompt block."""
        facts: list[KnowledgeFact] = []
        for category in _PROFILE_CATEGORIES:
            try:
                hits = await self._knowledge.search(category, k=self._knowledge_top_k)
            except Exception as exc:  # noqa: BLE001
                log.warning(
                    "assistant.memory.manager.profile.search_failed",
                    category=category,
                    error=str(exc),
                )
                continue
            facts.extend(hits)
        if not facts:
            return ""
        lines = ["[Profile]"]
        for f in facts:
            lines.append(f"- {f.key}: {f.value}")
        return "\n".join(lines)

    # ------------------------------------------------------------------
    # Memory extraction (durable facts from conversation)
    # ------------------------------------------------------------------

    async def remember_notes(self, notes: list[MemoryNote]) -> int:
        """Persist the durable facts a turn's `[MEMORY]` notes described.

        Applies a hard allowlist so noise can never become a fact:
        category must be known, confidence must clear the floor, and
        the value must be sane. Returns how many notes were kept.
        """
        kept = 0
        for note in notes:
            if not self._accept_note(note):
                continue
            await self.set_profile_fact(
                note.key,
                note.value,
                category=note.category,
                source="agent",
                confidence=note.confidence,
            )
            kept += 1
        if kept:
            log.info(
                "assistant.memory.manager.remembered",
                kept=kept,
                total=len(notes),
            )
        return kept

    def _accept_note(self, note: MemoryNote) -> bool:
        if note.category not in _NOTE_CATEGORIES:
            return False
        if note.confidence < self._memory_confidence:
            return False
        value = note.value.strip()
        if not value or len(value) < 2 or len(value) > 512:
            return False
        if note.key.strip().lower() == "name" and len(value) > 64:
            return False
        return True

    # ------------------------------------------------------------------
    # Episodic memory (conversation history)
    # ------------------------------------------------------------------

    async def append_turn(
        self,
        *,
        session_id: str,
        user_text: str,
        assistant_text: str,
        turn_index: int,
        tool_calls: list[dict[str, Any]] | None = None,
        tool_results: list[dict[str, Any]] | None = None,
    ) -> None:
        """Persist one user+assistant exchange to episodic memory, and
        index it into the semantic store so cross-session recall works."""
        now = datetime.now(UTC)
        pairs = [
            (EpisodicTurn(
                id=f"{session_id}:{turn_index}:u",
                session_id=session_id,
                turn_index=turn_index * 2,
                role="user",
                content=user_text,
                tool_calls=list(tool_calls or []),
                tool_results=list(tool_results or []),
                timestamp=now,
            )),
            (EpisodicTurn(
                id=f"{session_id}:{turn_index}:a",
                session_id=session_id,
                turn_index=turn_index * 2 + 1,
                role="assistant",
                content=assistant_text,
                tool_calls=list(tool_calls or []),
                tool_results=list(tool_results or []),
                timestamp=now,
            )),
        ]
        for turn in pairs:
            try:
                await self._episodic.append(turn)
            except Exception as exc:  # noqa: BLE001
                log.warning(
                    "assistant.memory.manager.episodic.append_failed",
                    error=str(exc),
                )
        # Index the exchange into the semantic store (chunked, tags
        # stripped) so future turns can recall it even across sessions.
        for chunk_text in _chunk_for_semantic(user_text, assistant_text):
            try:
                await self._semantic.upsert(
                    SemanticChunk(
                        text=chunk_text,
                        source="conversation",
                        ts=now,
                        session_id=session_id,
                        tags=["conversation"],
                    )
                )
            except Exception as exc:  # noqa: BLE001
                log.warning(
                    "assistant.memory.manager.semantic.upsert_failed",
                    error=str(exc),
                )

    async def episodic_context(
        self, session_id: str, user_text: str
    ) -> str:
        """Retrieve *relevant* episodic memory: recent same-session turns
        plus semantically-ranked related chunks. Never the full history."""
        parts: list[str] = []
        recent: list[EpisodicTurn] = []
        try:
            recent = await self._episodic.last_n(session_id, self._episodic_n)
        except Exception as exc:  # noqa: BLE001
            log.warning("assistant.memory.manager.episodic.last_n_failed", error=str(exc))
            recent = []
        related: list[SemanticChunk] = []
        try:
            related = await self._semantic.search(
                user_text,
                k=self._semantic_top_k,
                min_score=self._semantic_relevance,
            )
        except Exception as exc:  # noqa: BLE001
            log.warning("assistant.memory.manager.episodic.semantic_failed", error=str(exc))
            related = []
        if recent:
            # The current exchange is already in the model's context (it is
            # the conversation), so only recent turns help continuity. Show
            # the last few exchanges, not the whole session.
            lines = [
                f"- [{t.role}] {t.content[:200]}" for t in recent[-self._episodic_n:]
            ]
            parts.append("Recent turns:\n" + "\n".join(lines))
        if related:
            # Drop semantic hits that duplicate the recent turns, then cap
            # the block so unrelated memories never flood the context.
            recent_texts = {t.content[:200] for t in recent}
            unique = [
                c for c in related
                if c.text[:200] not in recent_texts and c.text[:200] not in user_text
            ][: self._semantic_top_k]
            if unique:
                lines = [f"- {c.text[:200]}" for c in unique]
                parts.append("Related past conversations:\n" + "\n".join(lines))
        return "\n\n".join(parts)

    # ------------------------------------------------------------------
    # Working memory (session-scoped, temporary)
    # ------------------------------------------------------------------

    def set_working(self, session_id: str, key: str, value: str) -> None:
        self._working.set(session_id, key, value)

    def get_working(self, session_id: str, key: str) -> str | None:
        return self._working.get(session_id, key)

    def working_context(self, session_id: str) -> str:
        entries = self._working.snapshot(session_id)
        if not entries:
            return ""
        parts = ["[Working memory]"]
        for e in entries:
            parts.append(f"- {e.key}: {e.value}")
        return "\n".join(parts)

    def clear_working(self, session_id: str) -> None:
        """Clear session working memory (session expiry / manual reset)."""
        self._working.clear_session(session_id)

    def is_session_active(self, session_id: str) -> bool:
        return self._working.is_session_active(session_id)

    def touch_session(self, session_id: str, key: str, value: str) -> None:
        """Record session activity + a working-memory note in one call."""
        self.set_working(session_id, key, value)

    # ------------------------------------------------------------------
    # Turn context assembly
    # ------------------------------------------------------------------

    async def build_turn_context(
        self, session_id: str, user_text: str
    ) -> str:
        """Assemble the per-turn memory block for the prompt.

        Layered, compact, and provider-independent:
          1. Profile facts (durable)
          2. Working memory (current session only)
          3. Relevant episodic memory (recent + semantic)

        Returns "" when nothing is retrievable.
        """
        blocks: list[str] = []
        profile = await self.profile_context()
        if profile:
            blocks.append(profile)
        working = self.working_context(session_id)
        if working:
            blocks.append(working)
        episodic = await self.episodic_context(session_id, user_text)
        if episodic:
            blocks.append(episodic)
        if not blocks:
            return ""
        context = "[Memory context for this turn]\n" + "\n\n".join(blocks)
        return context[:_MAX_CONTEXT_CHARS]

    async def close(self) -> None:
        for store in (self._episodic, self._semantic, self._knowledge):
            close = getattr(store, "close", None)
            if callable(close):
                result = close()
                if hasattr(result, "__await__"):
                    await result
        self._working.clear_all()


def _chunk_for_semantic(user_text: str, assistant_text: str) -> list[str]:
    """Split a user+assistant exchange into semantic-indexable chunks.

    Strips internal directives (`[SPEAK]`/`[MEMORY]` tags) so the index
    never stores reasoning directives, only the conversation content.
    """
    import re

    def _clean(text: str) -> str:
        text = re.sub(r"\[SPEAK\]|\[/SPEAK\]|\[MEMORY\].*?\[/MEMORY\]", " ", text)
        return " ".join(text.split())

    body = f"{_clean(user_text)} / {_clean(assistant_text)}".strip()
    if not body:
        return []
    if len(body) <= _SEMANTIC_CHUNK_CHARS:
        return [body]
    chunks: list[str] = []
    start = 0
    while start < len(body):
        chunks.append(body[start : start + _SEMANTIC_CHUNK_CHARS])
        start += _SEMANTIC_CHUNK_CHARS
    return chunks
