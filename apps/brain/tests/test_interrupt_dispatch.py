"""IPC dispatch for the Phase 5.5 barge-in `InterruptMsg`.

Verifies that an `InterruptMsg` frame sent over the Unix socket reaches
the registered orchestrator's `interrupt()` (cancelling the reasoning
stream + streaming TTS) and that the reply is a Pong.
"""

from __future__ import annotations

import asyncio
import socket
import struct
import uuid
from pathlib import Path

import pytest

from assistant.brain.types import Hello, InterruptMsg
from assistant.ipc.protocol import encode_frame


class _FakePublisher:
    def __init__(self) -> None:
        self.captured: list = []

    async def publish(self, msg) -> None:
        self.captured.append(msg)


class _RecordingOrchestrator:
    def __init__(self) -> None:
        self.interrupt_calls = 0

    async def interrupt(self) -> None:
        self.interrupt_calls += 1


@pytest.fixture
def short_socket(tmp_path) -> Path:
    p = Path("/tmp") / f"assistant-intr-{uuid.uuid4().hex[:8]}.sock"
    yield p
    if p.exists():
        p.unlink()


@pytest.mark.asyncio
async def test_interrupt_msg_dispatches_to_orchestrator(short_socket: Path) -> None:
    from assistant.ipc import server as ipc_server

    orch = _RecordingOrchestrator()
    ipc_server.set_brain_orchestrator(orch)  # type: ignore[arg-type]
    try:
        server_task = asyncio.create_task(ipc_server.run_server(short_socket))
        try:
            for _ in range(50):
                if short_socket.exists():
                    break
                await asyncio.sleep(0.05)

            reader, writer = await asyncio.open_unix_connection(short_socket)
            # Register as a subscriber so the connection is accepted.
            writer.write(encode_frame(Hello(id="1", world="subscribe")))
            await writer.drain()
            raw_len = await reader.readexactly(4)
            (length,) = struct.unpack(">I", raw_len)
            await reader.readexactly(length)

            # Send the interrupt.
            writer.write(encode_frame(InterruptMsg(id=str(uuid.uuid4()))))
            await writer.drain()
            raw_len = await reader.readexactly(4)
            (length,) = struct.unpack(">I", raw_len)
            payload = await reader.readexactly(length)

            from assistant.brain.types import Message

            reply = Message.model_validate_json(payload)
            assert reply.root.type == "pong"
            assert orch.interrupt_calls == 1

            writer.close()
            await writer.wait_closed()
        finally:
            server_task.cancel()
            try:
                await server_task
            except asyncio.CancelledError:
                pass
    finally:
        ipc_server.set_brain_orchestrator(None)


@pytest.mark.asyncio
async def test_interrupt_msg_without_orchestrator_is_pong(short_socket: Path) -> None:
    from assistant.ipc import server as ipc_server

    ipc_server.set_brain_orchestrator(None)
    server_task = asyncio.create_task(ipc_server.run_server(short_socket))
    try:
        for _ in range(50):
            if short_socket.exists():
                break
            await asyncio.sleep(0.05)

        reader, writer = await asyncio.open_unix_connection(short_socket)
        writer.write(encode_frame(Hello(id="1", world="subscribe")))
        await writer.drain()
        raw_len = await reader.readexactly(4)
        (length,) = struct.unpack(">I", raw_len)
        await reader.readexactly(length)

        writer.write(encode_frame(InterruptMsg(id=str(uuid.uuid4()))))
        await writer.drain()
        raw_len = await reader.readexactly(4)
        (length,) = struct.unpack(">I", raw_len)
        payload = await reader.readexactly(length)

        from assistant.brain.types import Message

        reply = Message.model_validate_json(payload)
        assert reply.root.type == "pong"

        writer.close()
        await writer.wait_closed()
    finally:
        server_task.cancel()
        try:
            await server_task
        except asyncio.CancelledError:
            pass
