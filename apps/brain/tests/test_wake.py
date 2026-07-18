"""Tests for the wake-word detector boundary (ADR-018).

Verifies:

* `NullWakeWordDetector.process_frame` is a no-op.
* `OpenWakeWordDetector` exposes the right Protocol surface.
* `decode_audio_frame` rebuilds the original Float32 samples bit-for-bit.
* The audio frame path inside `brain_handle_audio_message` actually runs
  the detector and emits a `WakeWord` event when the detector produces one.
"""

from __future__ import annotations

import asyncio
import base64
import uuid

import numpy as np
import pytest

from assistant.brain.types import AudioFrame, Message
from assistant.ipc.protocol import encode_frame
from assistant.wake import (
    NullWakeWordDetector,
    OpenWakeWordDetector,
    decode_audio_frame,
)


def test_null_wake_word_detector_is_a_noop() -> None:
    det = NullWakeWordDetector()
    samples = np.zeros((1280,), dtype=np.float32)
    out = det.process_frame(samples)
    assert out == []


def test_openwakeword_detector_exposes_protocol_surface() -> None:
    det = OpenWakeWordDetector(models=["hey_jarvis"])
    assert det.name == "OpenWakeWordDetector"
    assert hasattr(det, "warmup")
    assert hasattr(det, "process_frame")
    assert hasattr(det, "reset")


def test_decode_audio_frame_round_trips_samples() -> None:
    rng = np.random.default_rng(seed=0xC0FFEE)
    samples = rng.standard_normal(640).astype("<f4")
    encoded = base64.b64encode(samples.tobytes()).decode("ascii")

    rebuilt = decode_audio_frame(encoded, 16_000)
    assert rebuilt.dtype == np.float32
    assert np.array_equal(rebuilt, samples)


@pytest.mark.asyncio
async def test_brain_processes_audio_frame_through_wake_detector(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """An `AudioFrame` going through `brain_handle_audio_message` should be
    decoded and passed to the configured wake detector.

    We mock the module-level wake service to a stub that records the
    samples it sees and returns a synthetic `WakeWord` from one frame
    so we can verify the publish path.
    """
    import assistant.voice.orchestrator as orch

    # Capture which frames the detector sees and return a fake wake match
    # only on the third frame so we can also verify the orchestrator emits
    # one wake event per match.
    seen: list[list[float]] = []
    matches_to_emit = 2  # only on the second call

    class StubWake:
        name = "StubWake"
        async def warmup(self) -> None:
            return None

        def process_frame(self, samples):
            seen.append(samples.tolist())
            if len(seen) == matches_to_emit:
                from assistant.brain.types import WakeWord
                return [
                    WakeWord(
                        id=str(uuid.uuid4()),
                        word="hey_assistant",
                        confidence=0.91,
                        model_id="stub_v0",
                    )
                ]
            return []

        def reset(self) -> None:
            seen.clear()

    orch._wake.detector = StubWake()

    # Replace the publisher with a simple list-collecting stub. The orchestrator
    # calls `await publisher.publish(msg)`, so the stub provides an async
    # method that appends to a list.
    captured: list[Message] = []

    class _CapturingBus:
        async def publish(self, message: Message) -> None:
            captured.append(message)

        async def stream(self, _subscriber_id):  # pragma: no cover
            return
            yield  # for type checker

    monkeypatch.setattr(orch, "get_publisher", lambda: _CapturingBus())

    payload_b64 = base64.b64encode(np.zeros(320, dtype="<f4").tobytes()).decode("ascii")

    # Feed enough frames to trigger the second-call match.
    for _ in range(matches_to_emit):
        msg = Message(
            root=AudioFrame(
                id=str(uuid.uuid4()),
                samples_b64=payload_b64,
                sample_rate_hz=16_000,
                frame_index=1,
                stream_id="main",
            )
        )
        reply = await orch.brain_handle_audio_message(msg)
        assert reply.root.type == "pong"

    assert len(seen) == matches_to_emit
    # At least one wake event published.
    wake_published = [m for m in captured if m.root.type == "wake_word"]
    assert len(wake_published) >= 1
    assert wake_published[0].root.word == "hey_assistant"
