"""pytest smoke tests for Phase 0 + Phase 1."""

from __future__ import annotations

import asyncio
import base64
import socket
import struct
import uuid
from pathlib import Path

import pytest

from assistant.brain.backend import get_backend
from assistant.brain.types import (
    Hello,
    Message,
    SttFinal,
    SttPartial,
    VadState,
    WakeWord,
)
from assistant.ipc.protocol import decode_frame, encode_frame
import base64


def test_agent_backend_factory_returns_brain_runtime() -> None:
    backend = get_backend()
    assert type(backend).__name__ == "PydanticAgentBackend"


def test_encode_decode_roundtrip() -> None:
    msg = Hello(id=str(uuid.uuid4()), world="round-trip")
    payload = encode_frame(msg)
    decoded = decode_frame(payload[4:])  # strip length prefix for this test
    assert isinstance(decoded, Message)
    assert decoded.root.world == "round-trip"


def test_vad_state_serialises_within_envelope() -> None:
    msg = VadState(
        id=str(uuid.uuid4()),
        state="speech_start",
        speech_prob=0.81,
        frame_index=42,
    )
    wire = msg.model_dump_json()
    decoded = Message.model_validate_json(wire)
    assert isinstance(decoded.root, VadState)
    assert decoded.root.state == "speech_start"
    assert decoded.root.speech_prob == 0.81
    assert decoded.root.frame_index == 42


def test_wake_word_event_serialises() -> None:
    msg = WakeWord(
        id=str(uuid.uuid4()),
        word="hey_assistant",
        confidence=0.92,
        model_id="hey_assistant_v0",
    )
    wire = msg.model_dump_json()
    decoded = Message.model_validate_json(wire)
    assert isinstance(decoded.root, WakeWord)
    assert decoded.root.word == "hey_assistant"


def test_stt_partial_serialises() -> None:
    msg = SttPartial(
        id=str(uuid.uuid4()),
        text="what's the weather",
        language="en",
        utterance_id="u1",
    )
    wire = msg.model_dump_json()
    decoded = Message.model_validate_json(wire)
    assert isinstance(decoded.root, SttPartial)
    assert decoded.root.text == "what's the weather"


def test_stt_final_serialises_with_optional_audio_path() -> None:
    msg = SttFinal(
        id=str(uuid.uuid4()),
        text="what's the weather in tokyo",
        language="en",
        utterance_id="u1",
        audio_path="/tmp/assistant/audio/u1.wav",
    )
    wire = msg.model_dump_json()
    decoded = Message.model_validate_json(wire)
    assert isinstance(decoded.root, SttFinal)
    assert decoded.root.audio_path is not None
    assert decoded.root.text.endswith("tokyo")


def test_stt_audio_base64_round_trip() -> None:
    """Audio frames are base64-encoded float32 PCM; decode should reproduce them."""
    from assistant.brain.types import TtsAudio

    samples = (b"\x00\x00\x00\x40") * 32  # 32 float32 = 1.0f samples
    msg = TtsAudio(
        id=str(uuid.uuid4()),
        generation_id=1,
        sample_rate_hz=24000,
        samples_b64=base64.b64encode(samples).decode("ascii"),
        flush=True,
    )
    wire = msg.model_dump_json()
    decoded = Message.model_validate_json(wire)
    assert isinstance(decoded.root, TtsAudio)
    rebuilt = base64.b64decode(decoded.root.samples_b64)
    assert len(rebuilt) == len(samples)


def test_audio_frame_payload_round_trip() -> None:
    """AudioFrame JSON serialises and decodes; decoder rebuilds samples."""
    import numpy as np

    from assistant.brain.types import AudioFrame
    from assistant.wake import decode_audio_frame

    rng = np.random.default_rng(seed=42)
    samples_f32 = rng.standard_normal(320).astype("<f4")  # 20 ms @ 16 kHz mono
    payload_b64 = base64.b64encode(samples_f32.tobytes()).decode("ascii")

    msg = AudioFrame(
        id=str(uuid.uuid4()),
        samples_b64=payload_b64,
        sample_rate_hz=16000,
        frame_index=7,
        stream_id="main",
    )
    wire = msg.model_dump_json()
    decoded = Message.model_validate_json(wire)
    assert isinstance(decoded.root, AudioFrame)
    assert decoded.root.frame_index == 7
    assert decoded.root.sample_rate_hz == 16_000

    rebuilt = decode_audio_frame(decoded.root.samples_b64, decoded.root.sample_rate_hz)
    assert rebuilt.dtype == np.float32
    assert rebuilt.shape == samples_f32.shape
    # Bit-exact round trip (we explicitly use little-endian Float32).
    assert np.array_equal(rebuilt, samples_f32)


@pytest.fixture
def short_socket(tmp_path) -> Path:
    """macOS AF_UNIX caps paths at ~104 chars; use /tmp directly."""
    p = Path("/tmp") / f"assistant-test-{uuid.uuid4().hex[:8]}.sock"
    yield p
    if p.exists():
        p.unlink()


@pytest.mark.asyncio
async def test_run_server_responds_to_hello(short_socket: Path) -> None:
    from assistant.ipc.server import run_server

    server_task = asyncio.create_task(run_server(short_socket))
    try:
        for _ in range(50):
            if short_socket.exists():
                break
            await asyncio.sleep(0.05)

        reader, writer = await asyncio.open_unix_connection(short_socket)
        writer.write(encode_frame(Hello(id="1", world="pytest")))
        await writer.drain()
        raw_len = await reader.readexactly(4)
        (length,) = struct.unpack(">I", raw_len)
        payload = await reader.readexactly(length)
        reply = decode_frame(payload)
        assert reply.root.type == "hello"
        assert reply.root.world == "pytest"

        writer.close()
        await writer.wait_closed()
    finally:
        server_task.cancel()
        try:
            await server_task
        except asyncio.CancelledError:
            pass


@pytest.mark.asyncio
async def test_run_server_processes_stt_events(short_socket: Path) -> None:
    """Phase 1: STT events cross the wire and the server acknowledges them."""
    from assistant.ipc.server import run_server

    server_task = asyncio.create_task(run_server(short_socket))
    try:
        for _ in range(50):
            if short_socket.exists():
                break
            await asyncio.sleep(0.05)

        reader, writer = await asyncio.open_unix_connection(short_socket)
        # Send a partial + final pair; the server should reply with two Pongs.
        writer.write(
            encode_frame(
                SttPartial(
                    id=str(uuid.uuid4()),
                    text="hello",
                    utterance_id="u-1",
                )
            )
        )
        await writer.drain()
        writer.write(
            encode_frame(
                SttFinal(
                    id=str(uuid.uuid4()),
                    text="hello world",
                    utterance_id="u-1",
                )
            )
        )
        await writer.drain()

        # Read two ack frames
        raw_len = await reader.readexactly(4)
        (length,) = struct.unpack(">I", raw_len)
        ack1 = decode_frame(await reader.readexactly(length))
        raw_len = await reader.readexactly(4)
        (length,) = struct.unpack(">I", raw_len)
        ack2 = decode_frame(await reader.readexactly(length))

        assert ack1.root.type == "pong"
        assert ack2.root.type == "pong"

        writer.close()
        await writer.wait_closed()
    finally:
        server_task.cancel()
        try:
            await server_task
        except asyncio.CancelledError:
            pass
