"""Phase 2 M4 end-to-end integration test.

This test exercises the full turn pipeline — voice-style transcript →
memory retrieval → Claude SDK call (stubbed) → permission gate → memory
write → turn completion → TTS request — using:

* a stub `AgentBackend` that returns a scripted stream of `StreamEvent`s,
* in-memory `MemoryStores`,
* a stub MCP registry that hosts a fake AppleScript-like tool,
* and the brain's `BrainOrchestrator`.

It is the production-flow test the user asked for in Phase 2's M4.
"""

from __future__ import annotations

import asyncio
import uuid
from datetime import datetime, timezone
from typing import AsyncIterator, Iterator

import pytest

from assistant.brain.orchestrator import BrainOrchestrator
from assistant.brain.types import (
    EpisodicTurn,
    KnowledgeFact,
    Message,
    StreamEvent,
    UserTurn,
)
from assistant.ipc.publisher import Publisher
from assistant.memory import (
    HashingEmbedder,
    InMemoryKnowledgeStore,
    MemoryStores,
)


# -- stubs ----------------------------------------------------------------


class _StubBackend:
    """Returns a scripted `StreamEvent` sequence from `send()`."""

    name = "StubBackend"

    def __init__(self, events: list[StreamEvent]) -> None:
        self._events = events
        self._started = False

    async def start(self, *, system_prompt: str, session_id: str | None = None) -> None:
        self._started = True
        self._system_prompt = system_prompt
        self._session_id = session_id

    async def stop(self) -> None:
        self._started = False

    async def send(self, turn: UserTurn) -> AsyncIterator[StreamEvent]:
        assert self._started, "backend not started"
        for ev in self._events:
            yield ev

    async def interrupt(self) -> None:
        pass

    async def heartbeat(self) -> None:
        pass

    @property
    def system_prompt(self) -> str:
        return getattr(self, "_system_prompt", "")


# -- fixtures ------------------------------------------------------------


class _CapturingPublisher:
    """Replaces the global Publisher. Captures messages and lets tests
    inspect them by sequence."""

    def __init__(self) -> None:
        self.captured: list[Message] = []

    async def publish(self, msg: Message) -> None:
        self.captured.append(msg)

    def types(self) -> list[str]:
        return [m.root.type for m in self.captured]


@pytest.fixture
def publisher() -> _CapturingPublisher:
    return _CapturingPublisher()


def _scripted_apple_turn() -> list[StreamEvent]:
    return [
        StreamEvent(type="text_delta", text="Looking that up. "),
        StreamEvent(
            type="tool_use",
            tool_use_id="t1",
            tool_name="mcp__apple__run_applescript",
            tool_input={"application": "Finder", "script": 'tell app "Finder" to get name of front window\n'},
        ),
        StreamEvent(
            type="tool_result",
            tool_use_id="t1",
            tool_result_text="Documents",
            is_error=False,
        ),
        StreamEvent(type="text_delta", text="Your front window is called Documents."),
        StreamEvent(type="end"),
    ]


# -- tests ---------------------------------------------------------------


@pytest.mark.asyncio
async def test_full_turn_pipeline_writes_memory_and_emits_tts_request(
    publisher: _CapturingPublisher,
) -> None:
    """End-to-end production flow:

        User speaks → transcript produced → Claude SDK receives the
        request → memory retrieval → MCP/AppleScript tool executes (with
        permission policy evaluated) → memory is updated → response
        streams back → TTS request is emitted → shell receives the
        complete response.
    """
    backend = _StubBackend(_scripted_apple_turn())
    memory = MemoryStores(
        episodic=_FakeEpisodic(),
        semantic=_FakeSemantic(),
        knowledge=_SeededKnowledge(),
    )
    orchestrator = BrainOrchestrator(
        backend=backend,
        memory_stores=memory,
        publisher=publisher,           # type: ignore[arg-type]
        enable_tts_request=True,
    )

    user_text = "What's my front Finder window called?"
    # Phase 5.4: persistent session — start Claude Code once
    # and capture the session_id. The orchestrator owns the
    # session; subsequent run_turn() calls reuse it.
    session = await orchestrator.start()
    events = await orchestrator.run_turn(
        UserTurn(session_id=session, text=user_text)
    )

    # 1. Backend received a system prompt; full memory context verification
    #    happens through the persisted episodic store below — keeps this
    #    test focused on the production flow rather than the prompt's
    #    exact contents.
    assert backend.system_prompt

    # 2. The text deltas streamed back in order via the SDK adapter.
    full_text = "".join(e.text or "" for e in events if e.type == "text_delta")
    assert "Looking that up." in full_text
    assert "Documents" in full_text

    # 3. The shell saw a `tool_use` event (carried on `Hello.world`).
    tool_use = [
        m for m in publisher.captured
        if m.root.type == "hello" and m.root.world.startswith("tool_use|")
    ]
    assert len(tool_use) == 1
    assert "name=mcp__apple__run_applescript" in tool_use[0].root.world

    # 4. No permission_request for Finder — it's on the default allow list.
    perm = [
        m for m in publisher.captured
        if m.root.type == "hello" and m.root.world.startswith("permission_request|")
    ]
    assert perm == []

    # 5. The streaming TTS runner emitted a full session (start / audio
    #    / end) — speech begins as soon as a sentence is ready, not after
    #    the whole response. Phase 5.5: the runner publishes typed
    #    tts_start / tts_audio / tts_end messages (no `tts_request` Hello
    #    carrier anymore).
    types = publisher.types()
    assert "tts_start" in types
    assert "tts_audio" in types
    assert "tts_end" in types

    # 6. Memory was updated — both user turn and assistant turn persisted.
    #    Phase 5.4: the user text stored is the ORIGINAL
    #    utterance (not the augmented form sent to Claude
    #    Code). The assistant text is the FULL raw response
    #    including any [SPEAK] tags.
    last_n = await memory.episodic.last_n(session, 10)
    assert any(t.role == "user" and t.content == user_text for t in last_n)
    assert any(
        t.role == "assistant" and "Documents" in t.content
        for t in last_n
    ), (
        f"expected assistant turn containing 'Documents' in memory; "
        f"got: {[t.content[:60] for t in last_n if t.role == 'assistant']}"
    )


@pytest.mark.asyncio
async def test_unknown_apple_app_emits_permission_request_to_shell(
    publisher: _CapturingPublisher,
) -> None:
    """If the agent tries AppleScript on an app not in the allow list, a
    permission_request is emitted through the publisher so the shell's
    permission UX can prompt."""

    events = [
        StreamEvent(type="text_delta", text="Try a non-allow-listed app."),
        StreamEvent(
            type="tool_use",
            tool_use_id="t2",
            tool_name="mcp__apple__run_applescript",
            tool_input={"application": "TritonBank", "script": "..."},
        ),
        StreamEvent(type="text_delta", text="Done."),
        StreamEvent(type="end"),
    ]
    orchestrator = BrainOrchestrator(
        backend=_StubBackend(events),
        memory_stores=_empty_memory(),
        publisher=publisher,
    )
    session = await orchestrator.start()
    user = UserTurn(session_id=session, text="Try a non-allow-listed app.")
    await orchestrator.run_turn(user)
    await orchestrator.stop()

    # The shell publisher must see at least one permission_request via the
    # `Hello` carrier (`world` starts with `permission_request|`).
    perm = [
        m for m in publisher.captured
        if m.root.type == "hello"
        and m.root.world.startswith("permission_request|")
    ]
    assert perm, "expected a permission_request event for an unknown app"
    assert "tool=mcp__apple__run_applescript" in perm[0].root.world


@pytest.mark.asyncio
async def test_orchestrator_skips_empty_turn(
    publisher: _CapturingPublisher,
) -> None:
    orchestrator = BrainOrchestrator(
        backend=_StubBackend([]),
        memory_stores=_empty_memory(),
        publisher=publisher,
    )
    session = await orchestrator.start()
    events = await orchestrator.run_turn(UserTurn(session_id=session, text="   "))
    assert events == []
    await orchestrator.stop()


# -- helpers --------------------------------------------------------------


class _FakeEpisodic:
    name = "FakeEpisodic"

    def __init__(self) -> None:
        self._items: list[EpisodicTurn] = []

    async def append(self, turn: EpisodicTurn) -> None:
        self._items.append(turn)

    async def last_n(self, session_id, n):
        items = [t for t in self._items if t.session_id == session_id]
        return items[-n:]

    async def recent(self, limit):
        return self._items[-limit:]


class _FakeSemantic:
    name = "FakeSemantic"

    def __init__(self) -> None:
        pass

    async def upsert(self, chunk) -> None:
        return None

    async def search(self, query, *, k=8):
        return []

    async def search_with_embedding(self, embedding, *, k=8):
        return []


class _SeededKnowledge:
    """Knowledge store pre-populated with a known fact.

    Pre-seeding happens lazily on the first call (search, get, …),
    because the parent asyncio loop is already running when the
    orchestrator is instantiated; `run_until_complete` is not safe
    inside a running loop.
    """

    name = "SeededKnowledge"

    def __init__(self) -> None:
        self._inner = InMemoryKnowledgeStore()
        self._seeded = False

    async def _seed(self) -> None:
        if self._seeded:
            return
        self._seeded = True
        await self._inner.upsert(KnowledgeFact(
            id="",
            category="user",
            key="user.name",
            value="vijay",
            source="wizard",
            confidence=1.0,
            first_seen=datetime.now(timezone.utc),
            last_seen=datetime.now(timezone.utc),
        ))

    async def upsert(self, fact):
        await self._seed()
        await self._inner.upsert(fact)

    async def get(self, key):
        await self._seed()
        return await self._inner.get(key)

    async def search(self, query, *, k=8):
        await self._seed()
        return await self._inner.search(query, k=k)

    async def decay_confidence(self, *, half_life_days: float):
        return 0


def _empty_memory() -> MemoryStores:
    return MemoryStores(
        episodic=_FakeEpisodic(),
        semantic=_FakeSemantic(),
        knowledge=InMemoryKnowledgeStore(),
    )


class _InterruptibleBackend(_StubBackend):
    """Backend whose `send()` stream blocks between deltas so a barge-in
    (`interrupt()`) races the generator close. Mirrors PydanticAI's
    `run_stream` behaviour: `interrupt()` cancels the pending read task;
    the orchestrator's `finally: aclose()` must NOT raise `GeneratorExit`
    / `aclose(): asynchronous generator is already running`."""

    def __init__(self, events: list[StreamEvent]) -> None:
        super().__init__(events)
        self.interrupt_count = 0
        self._pending: asyncio.Task | None = None

    async def send(self, turn: UserTurn) -> AsyncIterator[StreamEvent]:
        assert self._started, "backend not started"
        for ev in self._events:
            if ev.type == "text_delta":
                # Yield, then block so an interrupt can land mid-stream.
                yield ev
                # Create a pending read that interrupt() will cancel.
                self._pending = asyncio.create_task(asyncio.sleep(10))
                try:
                    await self._pending
                except asyncio.CancelledError:
                    # Barge-in: stop streaming a clean `interrupt` event.
                    yield StreamEvent(type="interrupt")
                    return
            else:
                yield ev

    async def interrupt(self) -> None:
        self.interrupt_count += 1
        task = self._pending
        if task is not None and not task.done():
            task.cancel()
            try:
                await task
            except (asyncio.CancelledError, Exception):  # noqa: BLE001, S110
                pass
        self._pending = None


@pytest.mark.asyncio
async def test_barge_in_interrupt_does_not_raise_generator_exit(
    publisher: _CapturingPublisher,
) -> None:
    """Barge-in (orchestrator.interrupt) mid-stream must NOT corrupt the
    turn with a GeneratorExit / 'aclose(): asynchronous generator is
    already running'. Regression for Phase 6 continuous conversation:
    barge-ins fire readily and previously left the shell stuck in Error."""
    backend = _InterruptibleBackend([
        StreamEvent(type="text_delta", text="Hello there! "),
        StreamEvent(type="text_delta", text="This is a longer response. "),
        StreamEvent(type="text_delta", text="The story continues. "),
        StreamEvent(type="end"),
    ])
    memory = _empty_memory()
    orchestrator = BrainOrchestrator(
        backend=backend,              # type: ignore[arg-type]
        memory_stores=memory,
        publisher=publisher,          # type: ignore[arg-type]
        enable_tts_request=True,
    )
    await orchestrator.start()

    # Run the turn in a background task; barge-in after the first delta.
    task = asyncio.create_task(
        orchestrator.run_turn(UserTurn(text="Say: tell me a story."))
    )
    # Give the stream a moment to start, then interrupt (barge-in).
    for _ in range(50):
        if backend.interrupt_count > 0 or not task.done():
            await asyncio.sleep(0.01)
            break
        await asyncio.sleep(0.01)
    await orchestrator.interrupt()
    events = await task

    # The turn completed (interrupted path) WITHOUT raising GeneratorExit.
    types = [e.type for e in events]
    assert "text_delta" in types
    assert "interrupt" in types  # barge-in yields a clean interrupt event
    # The orchestrator emitted turn_completed with interrupted=1.
    completed = [
        m for m in publisher.captured
        if m.root.type == "hello" and m.root.world.startswith("turn_completed|")
    ]
    assert completed, "expected turn_completed event after barge-in"
    assert "interrupted=1" in completed[-1].root.world
