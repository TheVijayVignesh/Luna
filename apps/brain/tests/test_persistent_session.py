"""Persistent-session tests — Phase 5.4/5.5 architecture contract.

The orchestrator must hold the reasoning runtime alive for the entire
lifetime of the application, not start/stop per turn. This file pins
the contract with regression tests.

What we verify:
  - `start()` boots the backend ONCE; subsequent `run_turn` calls
    reuse the same session.
  - `start()` is idempotent: a second call does NOT re-initialise the
    backend.
  - `stop()` shuts the runtime down; a subsequent `run_turn` fails
    with the expected error.
  - Multiple `run_turn` calls share the same session_id; the backend's
    `start()` is called once.
  - `interrupt()` propagates to the backend without killing the
    session.
  - The dialogue layer is run on every text_delta; the spoken text is
    emitted as `speak_delta` events.
  - The streaming TTS runner receives the SPOKEN text (post-dialogue-
    layer), not the raw text — engineering prose never reaches the
    user, and speech begins before generation completes.
"""

from __future__ import annotations

from typing import AsyncIterator

import pytest

from assistant.brain.orchestrator import BrainOrchestrator
from assistant.brain.types import StreamEvent, UserTurn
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
    async def search(self, *a, **kw):
        return []

    async def search_with_embedding(self, *a, **kw):
        return []


class _EmptyKnowledge:
    def __init__(self) -> None:
        self._seeded = False

    async def search(self, *a, **kw):
        return []


def _empty_memory() -> MemoryStores:
    return MemoryStores(
        episodic=_FakeEpisodic(),
        semantic=_FakeSemantic(),
        knowledge=_EmptyKnowledge(),
    )


class _RecordingTtsService:
    """TtsService stub that records every synthesised text."""

    name = "RecordingTtsService"

    def __init__(self) -> None:
        self.synthesised_texts: list[str] = []

    def is_ready(self) -> bool:
        return True

    def list_voices(self) -> list[str]:
        return ["af_heart"]

    def synthesize(self, text: str, *, voice: str, speed: float):
        self.synthesised_texts.append(text)
        from assistant.tts import TtsFrame, TtsSynthesis

        return TtsSynthesis(
            frames=[TtsFrame(samples=[0.0] * 480, sample_rate_hz=24_000, flush=True)]
        )


class _CapturingPublisher:
    def __init__(self) -> None:
        self.captured: list = []

    async def publish(self, msg) -> None:
        self.captured.append(msg)

    def types(self) -> list[str]:
        return [m.root.type for m in self.captured]


class _RecordingBackend:
    """Backend that records every lifecycle call and emits
    scripted `StreamEvent`s per turn."""

    name = "RecordingBackend"

    def __init__(self, scripts: list[list[StreamEvent]] | None = None) -> None:
        self.start_calls = 0
        self.stop_calls = 0
        self.interrupt_calls = 0
        self._scripts = scripts or []
        self._turn_index = 0
        self._started = False
        self._system_prompt: str = ""
        self._session_id: str | None = None

    async def start(self, *, system_prompt: str, session_id: str | None = None) -> None:
        self.start_calls += 1
        self._started = True
        self._system_prompt = system_prompt
        self._session_id = session_id

    async def stop(self) -> None:
        self.stop_calls += 1
        self._started = False

    async def interrupt(self) -> None:
        self.interrupt_calls += 1

    async def heartbeat(self) -> None:
        pass

    async def send(self, turn: UserTurn) -> AsyncIterator[StreamEvent]:
        assert self._started, "backend not started"
        # Use try/finally so the turn counter advances even
        # if the consumer breaks out of the `async for` loop
        # (which is what the orchestrator does on `end` events).
        try:
            if self._turn_index < len(self._scripts):
                for ev in self._scripts[self._turn_index]:
                    yield ev
        finally:
            self._turn_index += 1


# -- tests -------------------------------------------------------------


@pytest.mark.asyncio
async def test_start_initialises_backend_once() -> None:
    backend = _RecordingBackend()
    orch = BrainOrchestrator(
        backend=backend,
        memory_stores=_empty_memory(),
        publisher=_CapturingPublisher(),  # type: ignore[arg-type]
    )
    session_id = await orch.start()
    assert backend.start_calls == 1
    assert session_id
    assert backend._session_id == session_id
    # Backend's system prompt is the fixed initial prompt.
    assert "[SPEAK]" in backend._system_prompt
    assert "brain" in backend._system_prompt.lower()


@pytest.mark.asyncio
async def test_multiple_turns_reuse_the_same_session() -> None:
    """Phase 5.4 acceptance: multiple conversations reuse
    the same Claude Code session."""
    backend = _RecordingBackend(scripts=[
        [StreamEvent(type="text_delta", text="[SPEAK]First.[/SPEAK]"),
         StreamEvent(type="end")],
        [StreamEvent(type="text_delta", text="[SPEAK]Second.[/SPEAK]"),
         StreamEvent(type="end")],
    ])
    orch = BrainOrchestrator(
        backend=backend,
        memory_stores=_empty_memory(),
        publisher=_CapturingPublisher(),  # type: ignore[arg-type]
    )
    session_id = await orch.start()
    # Two turns, both with the SAME session_id.
    await orch.run_turn(UserTurn(session_id=session_id, text="hi"))
    await orch.run_turn(UserTurn(session_id=session_id, text="again"))
    # Backend was started ONCE; not per turn.
    assert backend.start_calls == 1
    assert backend.stop_calls == 0
    # Backend was sent 2 turns.
    assert backend._turn_index == 2


@pytest.mark.asyncio
async def test_start_is_idempotent() -> None:
    """A second `start()` call must not re-initialise the
    backend. The session_id is preserved."""
    backend = _RecordingBackend()
    orch = BrainOrchestrator(
        backend=backend,
        memory_stores=_empty_memory(),
        publisher=_CapturingPublisher(),  # type: ignore[arg-type]
    )
    session_id_1 = await orch.start()
    session_id_2 = await orch.start()
    assert backend.start_calls == 1
    assert session_id_1 == session_id_2


@pytest.mark.asyncio
async def test_stop_drops_the_session() -> None:
    """`stop()` shuts Claude Code down. A subsequent
    `run_turn` must fail."""
    backend = _RecordingBackend(scripts=[
        [StreamEvent(type="text_delta", text="[SPEAK]hi.[/SPEAK]"),
         StreamEvent(type="end")],
    ])
    orch = BrainOrchestrator(
        backend=backend,
        memory_stores=_empty_memory(),
        publisher=_CapturingPublisher(),  # type: ignore[arg-type]
    )
    session_id = await orch.start()
    await orch.run_turn(UserTurn(session_id=session_id, text="hi"))
    await orch.stop()
    assert backend.stop_calls == 1
    # Subsequent turn must fail.
    with pytest.raises(RuntimeError, match="before start"):
        await orch.run_turn(UserTurn(session_id=session_id, text="hi again"))


@pytest.mark.asyncio
async def test_interrupt_propagates_without_killing_session() -> None:
    """Barge-in: `interrupt()` cancels the in-flight turn
    but the session is still alive. The next `run_turn`
    must succeed."""
    backend = _RecordingBackend(scripts=[
        # First turn: a long stream that the orchestrator
        # is mid-way through when interrupt fires.
        [StreamEvent(type="text_delta", text="[SPEAK]part1.[/SPEAK]"),
         StreamEvent(type="interrupt")],
        # Second turn: a fresh stream.
        [StreamEvent(type="text_delta", text="[SPEAK]part2.[/SPEAK]"),
         StreamEvent(type="end")],
    ])
    orch = BrainOrchestrator(
        backend=backend,
        memory_stores=_empty_memory(),
        publisher=_CapturingPublisher(),  # type: ignore[arg-type]
    )
    session_id = await orch.start()
    await orch.run_turn(UserTurn(session_id=session_id, text="first"))
    await orch.interrupt()
    assert backend.interrupt_calls == 1
    # Session still alive — second turn works.
    await orch.run_turn(UserTurn(session_id=session_id, text="second"))


@pytest.mark.asyncio
async def test_dialogue_layer_emits_speak_delta_per_token() -> None:
    """Every text_delta from Claude Code goes through the
    dialogue layer. Spoken text is emitted as `speak_delta`
    events on the publisher."""
    pub = _CapturingPublisher()
    backend = _RecordingBackend(scripts=[
        [StreamEvent(type="text_delta", text="[SPEAK]Hello[/SPEAK] there."),
         StreamEvent(type="end")],
    ])
    orch = BrainOrchestrator(
        backend=backend,
        memory_stores=_empty_memory(),
        publisher=pub,  # type: ignore[arg-type]
        enable_tts_request=False,  # no TTS for this test
    )
    session_id = await orch.start()
    await orch.run_turn(UserTurn(session_id=session_id, text="hi"))
    # The first text_delta contains a complete [SPEAK] block.
    # The dialogue layer emits "Hello" eagerly. The remaining
    # " there." has no [SPEAK] tag — the orchestrator should
    # fall back to emitting the raw text on `end`.
    speak_events = [
        m for m in pub.captured
        if m.root.type == "hello" and m.root.world.startswith("speak_delta|")
    ]
    assert speak_events, "no speak_delta events were emitted"
    # Concatenate all the spoken text. The world format is
    # `speak_delta|text=...|session=...` — pull the text= segment.
    def _extract_spoken(world: str) -> str:
        for part in world.split("|"):
            if part.startswith("text="):
                return part[len("text="):]
        return ""
    spoken = "".join(_extract_spoken(m.root.world) for m in speak_events)
    # "Hello" comes from the [SPEAK] block. The dialogue
    # layer's `flush()` on `end` returns the raw remaining
    # text (the fallback when there's no [SPEAK] tag).
    assert "Hello" in spoken


@pytest.mark.asyncio
async def test_streaming_tts_uses_spoken_text_not_raw_text() -> None:
    """The streaming TTS runner receives the SPOKEN text (post-
    dialogue-layer), not the raw engineering prose. This is the
    acceptance criterion: internal reasoning never reaches the user,
    and speech streams before generation completes."""
    pub = _CapturingPublisher()
    backend = _RecordingBackend(scripts=[
        # The reasoning engine emits raw engineering text with
        # [SPEAK]-tagged spoken text inside.
        [StreamEvent(
            type="text_delta",
            text="I checked the workspace. [SPEAK]Done.[/SPEAK]",
        ),
         StreamEvent(type="end")],
    ])
    tts = _RecordingTtsService()
    orch = BrainOrchestrator(
        backend=backend,
        memory_stores=_empty_memory(),
        publisher=pub,  # type: ignore[arg-type]
        tts_service=tts,
        enable_tts_request=True,
    )
    session_id = await orch.start()
    await orch.run_turn(UserTurn(session_id=session_id, text="check"))

    # The streaming runner published a full TTS session (start / audio /
    # end) for the spoken text.
    types = pub.types()
    assert "tts_start" in types
    assert "tts_audio" in types
    assert "tts_end" in types

    # The spoken text "Done." was synthesised; the engineering prose
    # "I checked the workspace." was NOT — that text was outside
    # [SPEAK] and is internal-only.
    spoken = " ".join(tts.synthesised_texts)
    assert "Done" in spoken
    assert "I checked the workspace" not in spoken


@pytest.mark.asyncio
async def test_session_started_event_emitted_once() -> None:
    """The `claude_code_session_started` event fires once
    at start(); the shell uses it to capture the session_id
    and to drive the 'Reconnecting…' indicator."""
    pub = _CapturingPublisher()
    backend = _RecordingBackend()
    orch = BrainOrchestrator(
        backend=backend,
        memory_stores=_empty_memory(),
        publisher=pub,  # type: ignore[arg-type]
    )
    session_id = await orch.start()
    session_events = [
        m for m in pub.captured
        if m.root.type == "hello" and m.root.world.startswith(
            "claude_code_session_started|"
        )
    ]
    assert len(session_events) == 1
    assert session_id in session_events[0].root.world


@pytest.mark.asyncio
async def test_raw_text_delta_event_not_emitted_to_shell() -> None:
    """The shell never sees `text_delta` events directly —
    only `speak_delta`. The raw text is internal."""
    pub = _CapturingPublisher()
    backend = _RecordingBackend(scripts=[
        [StreamEvent(type="text_delta", text="raw engineering text"),
         StreamEvent(type="end")],
    ])
    orch = BrainOrchestrator(
        backend=backend,
        memory_stores=_empty_memory(),
        publisher=pub,  # type: ignore[arg-type]
        enable_tts_request=False,
    )
    session_id = await orch.start()
    await orch.run_turn(UserTurn(session_id=session_id, text="hi"))
    # No `text_delta` events should be published to the shell.
    text_delta_events = [
        m for m in pub.captured
        if m.root.type == "hello" and m.root.world.startswith("text_delta|")
    ]
    assert text_delta_events == [], (
        "text_delta events must NOT reach the shell; "
        "only the dialogue-layer-filtered speak_delta should"
    )


@pytest.mark.asyncio
async def test_thinking_delta_never_reaches_shell() -> None:
    """Internal reasoning must never reach the shell."""
    pub = _CapturingPublisher()
    backend = _RecordingBackend(scripts=[
        [StreamEvent(type="thinking_delta", thinking="internal reasoning"),
         StreamEvent(type="text_delta", text="[SPEAK]hi[/SPEAK]"),
         StreamEvent(type="end")],
    ])
    orch = BrainOrchestrator(
        backend=backend,
        memory_stores=_empty_memory(),
        publisher=pub,  # type: ignore[arg-type]
        enable_tts_request=False,
    )
    session_id = await orch.start()
    await orch.run_turn(UserTurn(session_id=session_id, text="hi"))
    thinking_events = [
        m for m in pub.captured
        if m.root.type == "hello" and "thinking" in m.root.world.lower()
    ]
    assert thinking_events == [], (
        "thinking_delta events must NEVER reach the shell"
    )
