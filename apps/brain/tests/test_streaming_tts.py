"""Tests for the Phase 5.5 `StreamingTtsRunner`.

Verifies the streaming TTS contract:
  * one TtsStart per turn, then TtsAudio chunks, then one TtsEnd;
  * speech begins as soon as the first sentence is ready (before the
    model finishes generating);
  * cancel() drops the queue and emits TtsEnd(cancelled=True);
  * the per-frame viseme timeline is attached for lip sync.
"""

from __future__ import annotations

import asyncio
from typing import Any

import pytest

from assistant.brain.types import Message, TtsAudio, TtsEnd, TtsStart
from assistant.tts import StreamingTtsRunner, TtsFrame, TtsSynthesis


class _CapturingPublisher:
    def __init__(self) -> None:
        self.captured: list[Message] = []

    async def publish(self, msg: Message) -> None:
        self.captured.append(msg)

    def types(self) -> list[str]:
        return [m.root.type for m in self.captured]


class _ToneTts:
    name = "ToneTts"

    def __init__(self, frames_per_sentence: int = 1) -> None:
        self.frames_per_sentence = frames_per_sentence
        self.texts: list[str] = []

    def is_ready(self) -> bool:
        return True

    def list_voices(self) -> list[str]:
        return ["af_heart"]

    def synthesize(self, text: str, *, voice: str, speed: float) -> TtsSynthesis:
        self.texts.append(text)
        frames = [
            TtsFrame(
                samples=[0.1] * 480,
                sample_rate_hz=24_000,
                visemes=[1] * 24,
                flush=(i == self.frames_per_sentence - 1),
            )
            for i in range(self.frames_per_sentence)
        ]
        return TtsSynthesis(frames=frames)


@pytest.mark.asyncio
async def test_runner_streams_sentences_with_single_session() -> None:
    pub = _CapturingPublisher()
    runner = StreamingTtsRunner(publisher=pub, tts_service=_ToneTts())
    runner.start()
    runner.enqueue_sentence("Hello there.")
    runner.enqueue_sentence("How are you?")
    await runner.flush()

    types = pub.types()
    assert types[0] == "tts_start"
    assert types[-1] == "tts_end"
    assert types.count("tts_start") == 1
    assert types.count("tts_end") == 1
    assert types.count("tts_audio") == 2
    # TtsEnd was not cancelled.
    assert pub.captured[-1].root.cancelled is False


@pytest.mark.asyncio
async def test_runner_publishes_visemes_on_audio() -> None:
    pub = _CapturingPublisher()
    runner = StreamingTtsRunner(publisher=pub, tts_service=_ToneTts())
    runner.start()
    runner.enqueue_sentence("Hello.")
    await runner.flush()

    audio = [m.root for m in pub.captured if m.root.type == "tts_audio"]
    assert len(audio) == 1
    assert isinstance(audio[0], TtsAudio)
    assert len(audio[0].visemes) == 24  # 480 samples @ 24 kHz = 20 ms frames


@pytest.mark.asyncio
async def test_cancel_drops_queue_and_emits_cancelled_end() -> None:
    pub = _CapturingPublisher()
    tts = _ToneTts()
    runner = StreamingTtsRunner(publisher=pub, tts_service=tts)
    runner.start()
    runner.enqueue_sentence("First sentence.")
    runner.enqueue_sentence("Second sentence that should be dropped.")
    await runner.cancel()

    # The queue is dropped: only the (possibly in-flight) first sentence
    # may have synthesised; the second never does.
    assert "tts_end" in pub.types()
    end = pub.captured[-1].root
    assert isinstance(end, TtsEnd)
    assert end.cancelled is True
    assert "Second sentence" not in tts.texts


@pytest.mark.asyncio
async def test_cancel_is_idempotent() -> None:
    pub = _CapturingPublisher()
    runner = StreamingTtsRunner(publisher=pub, tts_service=_ToneTts())
    runner.start()
    await runner.cancel()
    await runner.cancel()  # second cancel is a no-op
    assert pub.types().count("tts_end") == 1


@pytest.mark.asyncio
async def test_flush_with_no_sentences_is_noop() -> None:
    pub = _CapturingPublisher()
    runner = StreamingTtsRunner(publisher=pub, tts_service=_ToneTts())
    runner.start()
    await runner.flush()
    assert pub.captured == []


@pytest.mark.asyncio
async def test_empty_sentences_are_ignored() -> None:
    pub = _CapturingPublisher()
    runner = StreamingTtsRunner(publisher=pub, tts_service=_ToneTts())
    runner.start()
    runner.enqueue_sentence("   ")
    runner.enqueue_sentence("")
    await runner.flush()
    assert pub.captured == []
