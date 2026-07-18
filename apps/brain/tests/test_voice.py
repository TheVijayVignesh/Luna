"""Tests for the Phase 1 voice orchestrator + publisher bus."""

from __future__ import annotations

import asyncio
import uuid

import pytest

from assistant.brain.types import (
    Hello,
    Message,
    SttFinal,
    VadState,
    WakeWord,
)
from assistant.ipc.publisher import Publisher


@pytest.mark.asyncio
async def test_publisher_fans_out_to_multiple_subscribers() -> None:
    bus = Publisher()
    a = await bus.subscribe()
    b = await bus.subscribe()

    msg = Message(
        root=VadState(
            id=str(uuid.uuid4()),
            state="speech_start",
            speech_prob=0.7,
            frame_index=1,
        )
    )
    await bus.publish(msg)

    seq_a = await a.queue.get()
    seq_b = await b.queue.get()
    assert isinstance(seq_a.root, VadState)
    assert isinstance(seq_b.root, VadState)
    assert seq_a.root.speech_prob == 0.7

    await bus.unsubscribe(a.id)
    await bus.unsubscribe(b.id)


@pytest.mark.asyncio
async def test_publisher_stream_does_not_deadlock_with_publish() -> None:
    """Regression test: Publisher.stream() must NOT hold self._lock during
    the async iteration, otherwise concurrent publish() calls would deadlock.

    Discovered and fixed in Phase 1.1 (the smoke test caught it).
    """
    bus = Publisher()
    sub = await bus.subscribe()

    received: list[Message] = []

    async def consume() -> None:
        async for msg in bus.stream(sub.id):
            received.append(msg)
            if len(received) >= 3:
                return

    consumer = asyncio.create_task(consume())

    # Schedule publishers; with the old bug, these would each block on the
    # lock held by the consumer's generator. With the fix they complete
    # promptly.
    for i in range(3):
        await bus.publish(
            Message(
                root=VadState(
                    id=str(uuid.uuid4()),
                    state="speech",
                    speech_prob=0.5,
                    frame_index=i,
                )
            )
        )

    await asyncio.wait_for(consumer, timeout=2.0)
    await bus.unsubscribe(sub.id)
    assert len(received) == 3


@pytest.mark.asyncio
async def test_publisher_drops_on_full_queue_without_blocking() -> None:
    bus = Publisher(max_queue=1)
    sub = await bus.subscribe()
    # Force overflow
    for i in range(50):
        msg = Message(
            root=VadState(
                id=str(uuid.uuid4()),
                state="speech",
                speech_prob=0.5,
                frame_index=i,
            )
        )
        await bus.publish(msg)
    # The publisher shouldn't have raised; the queue is bounded.
    assert sub.queue.qsize() <= 1
    await bus.unsubscribe(sub.id)


@pytest.mark.asyncio
async def test_orchestrator_routes_vad_event_to_publisher(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Sending a VadState through the orchestrator publishes it."""
    captured: list[Message] = []
    bus = Publisher()

    async def fake_publish(self, message):  # noqa: ARG001
        captured.append(message)

    monkeypatch.setattr(Publisher, "publish", fake_publish)

    import assistant.voice.orchestrator as orch

    monkeypatch.setattr(orch, "get_publisher", lambda: bus)

    msg = Message(
        root=VadState(
            id=str(uuid.uuid4()),
            state="speech",
            speech_prob=0.9,
            frame_index=42,
        )
    )
    reply = await orch.brain_handle_audio_message(msg)
    assert reply.root.type == "pong"

    assert len(captured) == 1
    assert isinstance(captured[0].root, VadState)
    assert captured[0].root.frame_index == 42


@pytest.mark.asyncio
async def test_orchestrator_publishes_wake_word(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    captured: list[Message] = []
    bus = Publisher()

    async def fake_publish(self, message):  # noqa: ARG001
        captured.append(message)

    monkeypatch.setattr(Publisher, "publish", fake_publish)

    import assistant.voice.orchestrator as orch

    monkeypatch.setattr(orch, "get_publisher", lambda: bus)

    msg = Message(
        root=WakeWord(
            id=str(uuid.uuid4()),
            word="hey assistant",
            confidence=0.9,
            model_id="vad_sliding_v0",
        )
    )
    reply = await orch.brain_handle_audio_message(msg)
    assert reply.root.type == "pong"
    assert len(captured) == 1
    assert isinstance(captured[0].root, WakeWord)


@pytest.mark.asyncio
async def test_orchestrator_returns_pong_for_stt_final(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    bus = Publisher()
    import assistant.voice.orchestrator as orch

    monkeypatch.setattr(orch, "get_publisher", lambda: bus)

    msg = Message(
        root=SttFinal(
            id=str(uuid.uuid4()),
            text="hello world",
            language="en",
            utterance_id="u-1",
        )
    )
    reply = await orch.brain_handle_audio_message(msg)
    assert reply.root.type == "pong"


@pytest.mark.asyncio
async def test_orchestrator_echoes_hello_from_audio_bridge(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    bus = Publisher()
    import assistant.voice.orchestrator as orch

    monkeypatch.setattr(orch, "get_publisher", lambda: bus)

    msg = Message(root=Hello(id="1", world="audio-bridge"))
    reply = await orch.brain_handle_audio_message(msg)
    # Hello echoes.
    assert reply.root.type == "hello"
    assert reply.root.world == "audio-bridge"
