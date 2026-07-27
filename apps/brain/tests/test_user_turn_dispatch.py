"""UserTurnMsg dispatch tests — Phase 5.4 IPC contract.

The shell's `BrainClaudeCode` adapter publishes a `UserTurn`
on `assistant://user_turn`. The Tauri shell's Rust process
relays it to the brain as a `UserTurnMsg` over the same
Unix socket that carries audio events. The brain's IPC
server's `_dispatch` routes `UserTurnMsg` to the registered
`BrainOrchestrator.run_turn()`.

This file pins:
  - `UserTurnMsg` decodes from the wire.
  - The IPC server dispatches `UserTurnMsg` to the
    orchestrator's `run_turn()`.
  - The dispatch path is fire-and-forget: the IPC reply
    is `Pong`; the actual turn runs in a background task.
  - An empty turn is a no-op.
  - A turn with no orchestrator registered returns a
    typed `Error` (so the shell can surface a clean
    failure).
  - Background exceptions in `run_turn` are caught and
    logged; the IPC server doesn't crash.
"""

from __future__ import annotations

import asyncio
import json
import socket
import struct
import time
import uuid
from pathlib import Path
from typing import Any, AsyncIterator

import pytest

from assistant.brain.orchestrator import BrainOrchestrator
from assistant.brain.types import (
    BrainStatus,
    Hello,
    Message,
    StreamEvent,
    UserTurn,
    UserTurnMsg,
)
from assistant.ipc import server as ipc_server
from assistant.ipc.protocol import encode_frame, read_frame, write_frame
from assistant.ipc.publisher import Publisher
from assistant.memory import MemoryStores


# -- stubs ------------------------------------------------------------


class _FakeEpisodic:
    def __init__(self) -> None:
        self._items: list = []

    async def append(self, turn) -> None:
        self._items.append(turn)

    async def last_n(self, session_id, n):
        return [t for t in self._items if t.session_id == session_id][-n:]

    async def recent(self, limit):
        return self._items[-limit:]


class _FakeSemantic:
    async def search(self, query, top_k=5):
        return []


class _FakeKnowledge:
    async def search(self, query, top_k=5):
        return []


def _mem() -> MemoryStores:
    return MemoryStores(
        episodic=_FakeEpisodic(),  # type: ignore[arg-type]
        semantic=_FakeSemantic(),  # type: ignore[arg-type]
        knowledge=_FakeKnowledge(),  # type: ignore[arg-type]
    )


class _FakeBackend:
    """Captures `start()` / `send()` / `interrupt()` / `stop()` calls."""

    def __init__(self) -> None:
        self.start_calls: list[dict] = []
        self.sent_turns: list[UserTurn] = []
        self.interrupt_calls = 0
        self.stop_calls = 0
        self._session_id: str | None = None
        # Pre-scripted events to stream back per turn. Each
        # call to `send()` consumes from the head.
        self.scripts: list[list[StreamEvent]] = []

    async def start(self, *, system_prompt: str, session_id: str) -> None:
        self.start_calls.append({"system_prompt": system_prompt, "session_id": session_id})
        self._session_id = session_id

    async def send(self, turn: UserTurn) -> AsyncIterator[StreamEvent]:
        self.sent_turns.append(turn)
        if not self.scripts:
            return
        events = self.scripts.pop(0)
        for e in events:
            yield e

    async def interrupt(self) -> None:
        self.interrupt_calls += 1

    async def stop(self) -> None:
        self.stop_calls += 1


def _orch(backend: _FakeBackend, publisher: Publisher) -> BrainOrchestrator:
    return BrainOrchestrator(
        backend=backend,  # type: ignore[arg-type]
        memory_stores=_mem(),
        publisher=publisher,
        tts_service=None,
        enable_tts_request=False,
    )


# -- tests ------------------------------------------------------------


@pytest.mark.asyncio
async def test_user_turn_msg_dispatches_to_orchestrator_run_turn():
    """The IPC server routes a `UserTurnMsg` to the active
    orchestrator's `run_turn()`. The reply is `Pong`; the
    turn runs in the background."""
    backend = _FakeBackend()
    backend.scripts = [
        [
            StreamEvent(type="text_delta", text="Hello."),
            StreamEvent(type="end"),
        ]
    ]
    publisher = Publisher()
    orch = _orch(backend, publisher)
    await orch.start()
    ipc_server.set_brain_orchestrator(orch)
    try:
        msg = Message(
            root=UserTurnMsg(
                id=uuid.uuid4().hex,
                text="hi there",
                session_id=None,
            )
        )
        reply = await ipc_server._dispatch(msg)
        # Reply is a Pong so the shell knows the brain
        # received the turn. The actual response events
        # flow back on the publisher bus.
        assert reply.root.type == "pong"
        # Wait for the background task to drain.
        for _ in range(50):
            await asyncio.sleep(0.02)
            if backend.sent_turns:
                break
        assert len(backend.sent_turns) == 1
        assert backend.sent_turns[0].text == "hi there"
    finally:
        await orch.stop()
        ipc_server.set_brain_orchestrator(None)


@pytest.mark.asyncio
async def test_empty_user_turn_is_a_no_op():
    """An empty user_turn returns Pong without calling run_turn."""
    backend = _FakeBackend()
    publisher = Publisher()
    orch = _orch(backend, publisher)
    await orch.start()
    ipc_server.set_brain_orchestrator(orch)
    try:
        msg = Message(
            root=UserTurnMsg(id=uuid.uuid4().hex, text="   ", session_id=None)
        )
        reply = await ipc_server._dispatch(msg)
        assert reply.root.type == "pong"
        await asyncio.sleep(0.05)
        # No turn was sent.
        assert backend.sent_turns == []
    finally:
        await orch.stop()
        ipc_server.set_brain_orchestrator(None)


@pytest.mark.asyncio
async def test_no_orchestrator_registered_returns_typed_error():
    """A turn with no orchestrator registered returns a
    typed `Error` so the shell can surface a clean failure."""
    ipc_server.set_brain_orchestrator(None)
    msg = Message(
        root=UserTurnMsg(id=uuid.uuid4().hex, text="hi", session_id=None)
    )
    reply = await ipc_server._dispatch(msg)
    assert reply.root.type == "error"
    assert reply.root.code == "no_orchestrator"


@pytest.mark.asyncio
async def test_user_turn_runs_in_background_task():
    """The IPC reply returns immediately; the turn runs in
    the background. The shell doesn't wait for the full
    turn to complete."""
    backend = _FakeBackend()

    async def slow_event(_turn):
        # Simulate a slow turn by yielding nothing for a
        # while. The `send` AsyncIterator will not be
        # consumed until run_turn awaits it.
        await asyncio.sleep(0.1)
        yield StreamEvent(type="end")

    # Use a custom script with a sleep.
    class _SlowBackend(_FakeBackend):
        async def send(self, turn):
            self.sent_turns.append(turn)
            await asyncio.sleep(0.05)
            yield StreamEvent(type="end")

    backend = _SlowBackend()
    publisher = Publisher()
    orch = _orch(backend, publisher)
    await orch.start()
    ipc_server.set_brain_orchestrator(orch)
    try:
        start = time.monotonic()
        msg = Message(
            root=UserTurnMsg(id=uuid.uuid4().hex, text="hi", session_id=None)
        )
        reply = await ipc_server._dispatch(msg)
        elapsed = time.monotonic() - start
        # The reply should return much faster than the
        # turn takes to run (which is ~50 ms).
        assert elapsed < 0.05
        assert reply.root.type == "pong"
    finally:
        await orch.stop()
        ipc_server.set_brain_orchestrator(None)


@pytest.mark.asyncio
async def test_user_turn_does_not_crash_on_run_turn_exception():
    """A background exception in `run_turn` is caught and
    logged; the IPC server continues to handle subsequent
    messages."""
    backend = _FakeBackend()
    publisher = Publisher()
    orch = _orch(backend, publisher)
    await orch.start()
    # Force the orchestrator's run_turn to raise by passing
    # a session_id that doesn't match the orchestrator's
    # current session. The orchestrator always uses its
    # own session_id (ignoring the caller's), so a normal
    # turn shouldn't fail. Instead, monkey-patch run_turn.
    original_run_turn = orch.run_turn

    async def boom(_turn):
        raise RuntimeError("synthetic test failure")

    orch.run_turn = boom  # type: ignore[assignment]
    ipc_server.set_brain_orchestrator(orch)
    try:
        msg = Message(
            root=UserTurnMsg(id=uuid.uuid4().hex, text="hi", session_id=None)
        )
        reply = await ipc_server._dispatch(msg)
        assert reply.root.type == "pong"
        # Wait for the background task to complete.
        for _ in range(50):
            await asyncio.sleep(0.02)
            if not orch._started:  # type: ignore[attr-defined]
                break
        # The IPC server is still responsive.
        reply2 = await ipc_server._dispatch(msg)
        assert reply2.root.type == "pong"
    finally:
        orch.run_turn = original_run_turn  # type: ignore[assignment]
        await orch.stop()
        ipc_server.set_brain_orchestrator(None)


@pytest.mark.asyncio
async def test_user_turn_with_images_and_audio_path_passes_through():
    """Image attachments and audio paths are forwarded to
    the orchestrator's `UserTurn` payload."""
    backend = _FakeBackend()
    backend.scripts = [
        [StreamEvent(type="end")]
    ]
    publisher = Publisher()
    orch = _orch(backend, publisher)
    await orch.start()
    ipc_server.set_brain_orchestrator(orch)
    try:
        msg = Message(
            root=UserTurnMsg(
                id=uuid.uuid4().hex,
                text="what is this?",
                session_id=None,
                images=["/tmp/screen.png"],
                audio_path="/tmp/voice-replay.wav",
            )
        )
        reply = await ipc_server._dispatch(msg)
        assert reply.root.type == "pong"
        for _ in range(50):
            await asyncio.sleep(0.02)
            if backend.sent_turns:
                break
        assert backend.sent_turns[0].images == ["/tmp/screen.png"]
        assert backend.sent_turns[0].audio_path == "/tmp/voice-replay.wav"
    finally:
        await orch.stop()
        ipc_server.set_brain_orchestrator(None)


@pytest.mark.asyncio
async def test_brain_status_ready_emitted_on_orchestrator_start():
    """The orchestrator publishes a `BrainStatus{state: ready}`
    event when `start()` completes. The shell uses this to
    transition the FSM out of Disconnected."""
    backend = _FakeBackend()
    publisher = Publisher()
    orch = _orch(backend, publisher)
    # Subscribe to capture published events.
    sub = await publisher.subscribe()
    try:
        await orch.start()
        # Drain the subscriber queue.
        events: list[Message] = []
        async for msg in publisher.stream(sub.id):
            events.append(msg)
            if len(events) >= 1:
                break
        # Find the BrainStatus event.
        statuses = [e for e in events if isinstance(e.root, BrainStatus)]
        assert len(statuses) == 1
        assert statuses[0].root.state == "ready"
        assert "claude_code_session_started" in (statuses[0].root.detail or "")
    finally:
        await publisher.mark_dead(sub.id)
        await publisher.unsubscribe(sub.id)
        await orch.stop()
