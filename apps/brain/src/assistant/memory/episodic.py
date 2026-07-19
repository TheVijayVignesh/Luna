"""SQLite-backed `EpisodicStore`.

One `episodic_turns` table per store. Indexes on `(session_id, turn_index)`
keep `last_n` fast. The whole store is a single aiosqlite connection;
PRAGMA `journal_mode=WAL` gives concurrent-read-friendly durability.
"""

from __future__ import annotations

import json
from typing import Any

import aiosqlite

from assistant.brain.types import EpisodicTurn

_SCHEMA = """
CREATE TABLE IF NOT EXISTS episodic_turns (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL,
    turn_index INTEGER NOT NULL,
    role TEXT NOT NULL,
    content TEXT NOT NULL,
    tool_calls TEXT,
    tool_results TEXT,
    importance REAL NOT NULL DEFAULT 1.0,
    embedding_id TEXT,
    created_at REAL NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_session_index ON episodic_turns(session_id, turn_index DESC);
CREATE INDEX IF NOT EXISTS idx_created_at ON episodic_turns(created_at DESC);
"""


class SQLiteEpisodicStore:
    """`EpisodicStore` over `aiosqlite`.

    A single connection is held for the lifetime of the store. WAL mode
    is enabled lazily on first connect.
    """

    def __init__(self, path: str) -> None:
        self._path = path
        self._conn: aiosqlite.Connection | None = None

    async def _ensure_connected(self) -> aiosqlite.Connection:
        if self._conn is not None:
            return self._conn
        conn = await aiosqlite.connect(self._path)
        await conn.execute("PRAGMA journal_mode=WAL")
        await conn.execute("PRAGMA foreign_keys=ON")
        await conn.executescript(_SCHEMA)
        await conn.commit()
        self._conn = conn
        return conn

    async def append(self, turn: EpisodicTurn) -> None:
        conn = await self._ensure_connected()
        await conn.execute(
            """
            INSERT OR REPLACE INTO episodic_turns
              (id, session_id, turn_index, role, content, tool_calls,
               tool_results, importance, embedding_id, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                turn.id,
                turn.session_id,
                turn.turn_index,
                turn.role,
                turn.content,
                _dump_json(turn.tool_calls),
                _dump_json(turn.tool_results),
                turn.importance,
                turn.embedding_id,
                turn.timestamp.timestamp(),
            ),
        )
        await conn.commit()

    async def last_n(self, session_id: str, n: int) -> list[EpisodicTurn]:
        conn = await self._ensure_connected()
        async with conn.execute(
            """
            SELECT id, session_id, turn_index, role, content, tool_calls,
                   tool_results, importance, embedding_id, created_at
              FROM episodic_turns
             WHERE session_id = ?
             ORDER BY turn_index DESC
             LIMIT ?
            """,
            (session_id, n),
        ) as cur:
            rows = await cur.fetchall()
        return [_row_to_turn(r) for r in reversed(rows)]

    async def recent(self, limit: int) -> list[EpisodicTurn]:
        conn = await self._ensure_connected()
        async with conn.execute(
            """
            SELECT id, session_id, turn_index, role, content, tool_calls,
                   tool_results, importance, embedding_id, created_at
              FROM episodic_turns
             ORDER BY created_at DESC
             LIMIT ?
            """,
            (limit,),
        ) as cur:
            rows = await cur.fetchall()
        return [_row_to_turn(r) for r in rows]

    async def close(self) -> None:
        if self._conn is not None:
            await self._conn.close()
            self._conn = None


def _dump_json(value: Any) -> str | None:
    if value is None:
        return None
    return json.dumps(value, default=str)


def _row_to_turn(row: tuple) -> EpisodicTurn:
    from datetime import datetime

    (id_, sid, idx, role, content, tool_calls, tool_results,
     importance, embedding_id, created_at) = row
    return EpisodicTurn(
        id=id_,
        session_id=sid,
        turn_index=idx,
        role=role,
        content=content,
        tool_calls=_load_json(tool_calls),
        tool_results=_load_json(tool_results),
        importance=importance or 1.0,
        embedding_id=embedding_id,
        timestamp=datetime.fromtimestamp(created_at),
    )


def _load_json(s: str | None) -> Any:
    if s is None:
        return None
    return json.loads(s)


class InMemoryEpisodicStore:
    """In-memory `EpisodicStore` — tests / minimal boots.

    Mirrors the SQLite store's behaviour without a database. Not durable;
    used when no persistent store is configured.
    """

    def __init__(self) -> None:
        self._turns: list[EpisodicTurn] = []

    async def append(self, turn: EpisodicTurn) -> None:
        self._turns.append(turn)

    async def last_n(self, session_id: str, n: int) -> list[EpisodicTurn]:
        rows = [t for t in self._turns if t.session_id == session_id]
        return rows[-n:]

    async def recent(self, limit: int) -> list[EpisodicTurn]:
        return self._turns[-limit:]
