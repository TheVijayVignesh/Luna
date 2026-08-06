"""Voice orchestrator.

Connects to the Swift audio bridge and:

* Translates audio-bridge messages (VadState/WakeWord/SttPartial/SttFinal)
  into events published on the brain's in-process publisher bus.
* Decodes forwarded raw PCM (AudioFrame) into float32 buffers and runs the
  configured `WakeWordDetector` (openWakeWord today, per ADR-018).
* Keeps the Swift bridge's responsibilities narrow: mic capture, AEC,
  resampling, framing. Everything downstream (wake word, STT, VAD-derived
  events) is the brain's responsibility.

Two surfaces:

* `VoiceOrchestrator.run_audio_client(socket_path)` — opens a Unix-socket
  client to the audio bridge, decodes frames, republishes onto the brain's
  publisher bus. Reconnects with exponential backoff.

* `brain_handle_audio_message(message)` — async function used by both the
  audio-bridge client and the IPC server to translate incoming audio
  messages into published events.
"""

from __future__ import annotations

import asyncio
import os
import uuid
from pathlib import Path

import structlog

from assistant.brain.types import (
    AudioFrame,
    Error,
    Hello,
    Message,
    Ping,
    Pong,
    SttFinal,
    SttPartial,
    VadState,
    WakeWord,
)
from assistant.ipc.protocol import read_frame, write_frame
from assistant.ipc.publisher import get_publisher
from assistant.wake import (
    NullWakeWordDetector,
    OpenWakeWordDetector,
    WakeWordDetector,
    decode_audio_frame,
)

log = structlog.get_logger("assistant.voice")


class _WakeService:
    """Module-level wake detector service so the orchestrator and the IPC
    client share state."""

    detector: WakeWordDetector = NullWakeWordDetector()
    pending_audio: list[float] = []
    armed_after_match: bool = False


_wake = _WakeService()


async def configure_wake_word(models: list[str]) -> None:
    """Configure the wake-word detector at startup. Falls back to
    NullWakeWordDetector if openwakeword isn't installed or its model fails
    to load."""
    detector: WakeWordDetector
    try:
        detector = OpenWakeWordDetector(models=models)
        await detector.warmup()
    except Exception as exc:  # noqa: BLE001 — best-effort initialisation
        log.warning("assistant.wake.init_failed", error=str(exc))
        detector = NullWakeWordDetector()

    _wake.detector = detector
    log.info("assistant.wake.configured", name=detector.name, models=models)


async def brain_handle_audio_message(message: Message) -> Message:
    """Translate an incoming audio-bridge message into a published event."""
    publisher = get_publisher()
    root = message.root

    if isinstance(root, VadState):
        log.info(
            "assistant.voice.vad",
            state=root.state,
            prob=root.speech_prob,
            frame=root.frame_index,
        )
        await publisher.publish(message)
        return _pong()

    if isinstance(root, WakeWord):
        log.info("assistant.voice.wake_word", word=root.word, conf=root.confidence)
        await publisher.publish(message)
        return _pong()

    if isinstance(root, SttPartial):
        log.info(
            "assistant.voice.stt.partial",
            utterance=root.utterance_id,
            text=root.text,
        )
        await publisher.publish(message)
        return _pong()

    if isinstance(root, SttFinal):
        log.info(
            "assistant.voice.stt.final",
            utterance=root.utterance_id,
            text=root.text,
        )
        await publisher.publish(message)
        return _pong()

    if isinstance(root, AudioFrame):
        return await _handle_audio_frame(root)

    if isinstance(root, Hello):
        return Message(root=Hello(id=str(uuid.uuid4()), world=root.world))

    if isinstance(root, Ping):
        return _pong()

    return Message(
        root=Error(
            id=str(uuid.uuid4()),
            code="not_implemented",
            message=f"audio message type {root.type} not handled",
        )
    )


async def _handle_audio_frame(frame: AudioFrame) -> Message:
    """Per ADR-018: the brain runs openWakeWord on forwarded PCM and
    emits any matches as `WakeWord` events via the publisher."""
    publisher = get_publisher()
    samples = decode_audio_frame(frame.samples_b64, frame.sample_rate_hz)
    matches = _wake.detector.process_frame(samples)

    log.debug(
        "assistant.voice.audio_frame",
        count=len(samples),
        stream=frame.stream_id,
        match_count=len(matches),
    )

    for wm in matches:
        await publisher.publish(Message(root=wm))

    return _pong()


def _pong() -> Message:
    return Message(root=Pong(id=str(uuid.uuid4()), ts_ms=_now_ms()))


def _now_ms() -> int:
    return int(_monotonic() * 1000)


def _monotonic() -> float:
    return asyncio.get_event_loop().time()


# ---- Client to the Swift audio bridge --------------------------------------


async def run_audio_client(socket_path: str | os.PathLike) -> None:
    """Connect to the Swift audio bridge and pump events into the publisher.

    Reconnects with exponential backoff if the bridge isn't bound yet."""
    path = Path(socket_path)
    while True:
        try:
            reader, writer = await asyncio.open_unix_connection(path)
            log.info("assistant.voice.audio_bridge.connected", socket=str(path))
            await _pump(reader, writer)
        except (ConnectionRefusedError, FileNotFoundError) as exc:
            log.warning(
                "assistant.voice.audio_bridge.disconnected",
                socket=str(path),
                error=str(exc),
            )
            await asyncio.sleep(min(5.0, 0.5 * (2 ** min(5, 4))))
        except Exception as exc:  # noqa: BLE001
            log.warning("assistant.voice.audio_bridge.error", error=str(exc))
            await asyncio.sleep(1.0)


async def _pump(reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
    """Read frames from the audio bridge and dispatch them."""
    log.info("assistant.voice.audio_pump.started")
    try:
        # Send a Hello so the bridge knows we're a real brain client.
        hello = Hello(id=str(uuid.uuid4()), world="brain-audio-client")
        await write_frame(writer, Message(root=hello))
        log.info("assistant.voice.audio_pump.hello_sent")
        ack = await read_frame(reader)
        log.info("assistant.voice.audio_pump.hello_acked", bytes=len(ack))

        frame_no = 0
        while True:
            payload = await read_frame(reader)
            frame_no += 1
            log.info(
                "assistant.voice.audio_pump.frame",
                n=frame_no,
                bytes=len(payload),
            )
            try:
                msg = Message.model_validate_json(payload)
            except Exception as exc:  # noqa: BLE001
                log.warning("assistant.voice.protocol_error", error=str(exc))
                continue
            reply = await brain_handle_audio_message(msg)
            await write_frame(writer, reply)
    except (asyncio.IncompleteReadError, ConnectionError) as exc:
        log.info("assistant.voice.audio_bridge.disconnected", error=str(exc))
    finally:
        try:
            writer.close()
            await writer.wait_closed()
        except Exception:  # noqa: BLE001
            pass


def reset_wake_state() -> None:
    """Reset arming — call after a turn completes."""
    _wake.detector.reset()
    _wake.armed_after_match = False
