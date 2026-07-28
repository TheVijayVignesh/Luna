"""Session-scoped working memory.

Working memory is temporary by design: it exists only while a
conversation session is active and is dropped the moment the session
ends. It holds the *current* conversational state — what the user is
working on, the recent topic, the last question — so the assistant can
pick up mid-conversation without a wake phrase.

Unlike episodic (durable SQLite) and profile/knowledge (durable LanceDB)
memory, working memory never touches disk. It is a plain in-memory dict
keyed by `(session_id, key)`. The `ConversationSessionManager` (or the
brain's own session timer) calls `clear_session()` on expiry.

The store is deliberately small and generic: keys are short strings
("goal", "topic", …), values are short strings. This keeps the memory
system provider-independent — nothing here knows about MiniMax or any
LLM. A future phase can grow it into a richer scoped store without
changing the interface.
"""

from __future__ import annotations

import threading
import time
from datetime import UTC, datetime

from assistant.brain.types import WorkingMemoryEntry


class WorkingMemoryStore:
    """In-memory, session-scoped key/value working memory.

    Thread-safety: the brain runs a single asyncio loop and memory is
    only touched from orchestrator tasks, but the store is also usable
    from sync helper threads, so we guard with a lock for safety.
    """

    def __init__(self, *, timeout_s: float | None = None) -> None:
        self._timeout_s = timeout_s
        self._lock = threading.Lock()
        # session_id -> { key: (value, updated_ts) }
        self._sessions: dict[str, dict[str, tuple[str, float]]] = {}
        self._last_activity: dict[str, float] = {}

    def set(self, session_id: str, key: str, value: str) -> None:
        now = time.monotonic()
        with self._lock:
            self._drop_expired(now)
            self._sessions.setdefault(session_id, {})[key] = (value, now)
            self._last_activity[session_id] = now

    def get(self, session_id: str, key: str) -> str | None:
        now = time.monotonic()
        with self._lock:
            self._drop_expired(now)
            bucket = self._sessions.get(session_id)
            if not bucket:
                return None
            entry = bucket.get(key)
            if entry is None:
                return None
            self._last_activity[session_id] = now
            return entry[0]

    def snapshot(self, session_id: str) -> list[WorkingMemoryEntry]:
        """All entries for a session, newest last, as typed values."""
        now = time.monotonic()
        with self._lock:
            self._drop_expired(now)
            bucket = self._sessions.get(session_id)
            if not bucket:
                return []
            out = [
                WorkingMemoryEntry(
                    key=k,
                    value=v[0],
                    session_id=session_id,
                    updated_at=datetime.fromtimestamp(v[1], tz=UTC),
                )
                for k, v in bucket.items()
            ]
            out.sort(key=lambda e: e.updated_at)
            return out

    def clear_session(self, session_id: str) -> None:
        with self._lock:
            self._sessions.pop(session_id, None)
            self._last_activity.pop(session_id, None)

    def clear_all(self) -> None:
        with self._lock:
            self._sessions.clear()
            self._last_activity.clear()

    def is_session_active(self, session_id: str) -> bool:
        now = time.monotonic()
        with self._lock:
            self._drop_expired(now)
            return session_id in self._last_activity

    def _drop_expired(self, now: float) -> None:
        """Expire sessions that have been idle longer than the timeout."""
        if self._timeout_s is None:
            return
        expired = [
            sid
            for sid, last in self._last_activity.items()
            if now - last > self._timeout_s
        ]
        for sid in expired:
            self._sessions.pop(sid, None)
            self._last_activity.pop(sid, None)
