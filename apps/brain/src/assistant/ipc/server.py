"""Unix-socket server the Tauri shell (and audio bridge) speak to.

Phase 1: each accepted connection is also subscribed to the in-process
Publisher so it receives broadcast events (VAD / wake word / STT partial /
final) as soon as they happen. The publisher uses per-subscriber bounded
queues so a slow consumer can't stall the audio pipeline.

Phase 5.4: the server also accepts `UserTurnMsg` frames from the
shell. The shell's `BrainClaudeCode` adapter publishes a turn on
`assistant://user_turn` (a Tauri-side IPC channel); the Rust
Tauri-shell process relays it to the brain as a `UserTurnMsg` over
the same Unix socket. The server's dispatcher hands the turn to
the registered `BrainOrchestrator.run_turn()` method. The
orchestrator is registered via `set_brain_orchestrator()`; the
caller is responsible for calling `start()` on the orchestrator
before any turns arrive.
"""

from __future__ import annotations

import asyncio
import os
import socket
import uuid
from pathlib import Path
from typing import TYPE_CHECKING, Any

import structlog

from assistant.brain.types import (
    Error,
    Hello,
    InterruptMsg,
    Message,
    Ping,
    Pong,
    UserTurnMsg,
)
from assistant.ipc.protocol import read_frame, write_frame
from assistant.ipc.publisher import Publisher, get_publisher
from assistant.voice.orchestrator import _pong, brain_handle_audio_message

if TYPE_CHECKING:
    from assistant.brain.orchestrator import BrainOrchestrator

log = structlog.get_logger("assistant.ipc")


# Phase 5.4: the orchestrator is registered at app startup and
# unregistered on shutdown. `_dispatch_user_turn` reads the global
# to find the active orchestrator. A module-level mutable keeps
# the dispatch path simple; the orchestrator has its own lock for
# concurrent run_turn() calls.
_active_orchestrator: BrainOrchestrator | None = None


def set_brain_orchestrator(orchestrator: BrainOrchestrator | None) -> None:
    """Register (or clear) the active orchestrator.

    Called by the app entry point after constructing the
    orchestrator and before any turns arrive. The IPC server's
    dispatch path uses the global to find the active instance.
    Passing None unregisters.
    """
    global _active_orchestrator
    _active_orchestrator = orchestrator
    if orchestrator is not None:
        log.info("assistant.ipc.orchestrator_registered")
    else:
        log.info("assistant.ipc.orchestrator_unregistered")


def get_brain_orchestrator() -> BrainOrchestrator | None:
    """Read-only access for tests."""
    return _active_orchestrator


def _socket_path_alive(path: Path) -> bool:
    try:
        s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        s.connect(str(path))
        s.close()
        return True
    except OSError:
        return False


async def _handle_connection(
    reader: asyncio.StreamReader,
    writer: asyncio.StreamWriter,
    publisher: Publisher,
    *,
    subscribe: bool = True,
) -> None:
    """Serve one connected peer.

    `subscribe=True` (the Tauri shell) registers the peer as a publisher
    subscriber and pumps broadcast events (voice/TTS/Claude events) to it.
    `subscribe=False` (the Swift audio bridge) is a send-only peer: it
    pushes audio frames + VAD/STT events INTO the brain; it never receives
    broadcast events (the bridge's IPC client never reads).
    """
    peer = writer.get_extra_info("peername") or "?"
    sub = None
    pump_task = None
    if subscribe:
        sub = await publisher.subscribe()
        log.info("assistant.ipc.peer.connected", peer=str(peer), sub=sub.id)
    else:
        log.info("assistant.ipc.audio_peer.connected", peer=str(peer))
    try:
        if sub is not None:
            # Spawn a pump that pushes broadcaster events to the shell.
            pump_task = asyncio.create_task(_pump_events(writer, publisher, sub.id))

        while True:
            payload = await read_frame(reader)
            try:
                message = Message.model_validate_json(payload)
            except Exception as exc:  # noqa: BLE001
                log.warning("assistant.ipc.protocol_error", error=str(exc))
                continue

            log.debug(
                "assistant.ipc.message_in",
                type=message.root.type,
                id=message.root.id,
            )
            reply = await _dispatch(message)
            # Send-only peers (the Swift audio bridge) never read replies;
            # writing one would fill the socket receive buffer and stall the
            # audio path once the buffer backs up. Only reply to
            # broadcast-subscribed peers (the Tauri shell).
            if subscribe:
                await write_frame(writer, reply)
    except (asyncio.IncompleteReadError, ConnectionError):
        log.info("assistant.ipc.peer.disconnected", peer=str(peer))
    except ValueError as exc:
        log.warning("assistant.ipc.protocol_error", error=str(exc))
    finally:
        if sub is not None:
            await publisher.mark_dead(sub.id)
            await publisher.unsubscribe(sub.id)
        if pump_task is not None:
            if not pump_task.done():
                pump_task.cancel()
                try:
                    await pump_task
                except (asyncio.CancelledError, Exception):  # noqa: BLE001, S110
                    pass
        writer.close()
        try:
            await writer.wait_closed()
        except Exception:  # noqa: BLE001, S110
            pass
        writer.close()
        try:
            await writer.wait_closed()
        except Exception:  # noqa: BLE001, S110
            pass


async def _pump_events(
    writer: asyncio.StreamWriter,
    publisher: Publisher,
    subscriber_id: str,
) -> None:
    """Push broadcast events (audio events from the bridge) to a connected peer."""
    async for msg in publisher.stream(subscriber_id):
        try:
            await write_frame(writer, msg)
        except (ConnectionError, asyncio.CancelledError):
            break
        except Exception as exc:  # noqa: BLE001
            log.warning("assistant.ipc.pump_error", error=str(exc))
            break


async def _dispatch(message: Message) -> Message:
    """Map an incoming message to a reply.

    Phase 1 also routes audio events through `brain_handle_audio_message`
    so the audio bridge can connect to the same `run_server` listener
    without a separate code path. The reply is always `Message(root=...)`.

    Phase 5.4: also routes `UserTurnMsg` to the active
    `BrainOrchestrator`. The reply is a `Pong` (so the shell
    knows the brain received the turn); the actual response
    events flow back on the publisher bus as `speak_delta`
    / `claude_code_token` / `claude_code_end` / etc.
    """
    if isinstance(message.root, Hello):
        return Message(root=Hello(id=str(uuid.uuid4()), world=message.root.world))

    if isinstance(message.root, Ping):
        return Message(root=Pong(id=str(uuid.uuid4()), ts_ms=_now_ms()))

    if isinstance(message.root, UserTurnMsg):
        return await _dispatch_user_turn(message.root)

    if isinstance(message.root, InterruptMsg):
        return await _dispatch_interrupt(message.root)

    return await brain_handle_audio_message(message)


async def _dispatch_user_turn(msg: UserTurnMsg) -> Message:
    """Hand a user turn to the active orchestrator.

    The orchestrator is registered via `set_brain_orchestrator()`.
    If no orchestrator is registered, or the orchestrator's
    `start()` hasn't been called, we return a typed Error. The
    shell sees the error and surfaces it as a turn failure.

    The turn is run as a background task so the IPC reply (Pong)
    returns immediately. The shell doesn't wait for the full
    turn to complete — it watches the publisher for speak_delta
    / claude_code_end events.
    """
    orchestrator = _active_orchestrator
    if orchestrator is None:
        log.warning("assistant.ipc.user_turn.no_orchestrator", text=msg.text[:80])
        return Message(
            root=Error(
                id=str(uuid.uuid4()),
                code="no_orchestrator",
                message="brain orchestrator is not registered",
            )
        )
    if not msg.text.strip():
        # Empty turn — no-op, just pong.
        return _pong()
    # Convert the wire message into the orchestrator's
    # internal `UserTurn` shape. The wire schema is a
    # subset; personality hints live in the system
    # prompt prefix on the orchestrator side and are
    # not carried over the wire.
    from assistant.brain.types import UserTurn as _UserTurn

    turn = _UserTurn(
        text=msg.text,
        session_id=msg.session_id,
        images=list(msg.images or []),
        audio_path=msg.audio_path,
    )
    # Fire the turn in the background. The orchestrator
    # streams events back through the publisher; the shell
    # receives them as `assistant://claude_code_event` on
    # the renderer side.
    asyncio.create_task(_run_turn_safely(orchestrator, turn))
    return _pong()


async def _dispatch_interrupt(msg: InterruptMsg) -> Message:
    """Cancel the in-flight turn (barge-in).

    The orchestrator's `interrupt()` cancels the backend's reasoning
    stream and the streaming TTS worker. The reply is a Pong; the
    shell already transitioned its FSM to Listening.
    """
    orchestrator = _active_orchestrator
    if orchestrator is None:
        return _pong()
    try:
        await orchestrator.interrupt()
    except Exception as exc:  # noqa: BLE001
        log.warning("assistant.ipc.interrupt.failed", error=str(exc))
    return _pong()


async def _run_turn_safely(orchestrator: BrainOrchestrator, turn: Any) -> None:
    """Run a turn, catching any exception and logging it.

    Without this wrapper, an unhandled exception inside
    `run_turn` would propagate to the asyncio task and
    show up as a warning in the brain log; we'd lose
    the chance to emit a typed error event back to the
    shell.
    """
    try:
        await orchestrator.run_turn(turn)
    except Exception as exc:  # noqa: BLE001
        log.error(
            "assistant.ipc.user_turn.failed",
            error=str(exc),
            text=turn.text[:80] if hasattr(turn, "text") else "?",
        )
        # Try to surface the failure to the shell. If the
        # orchestrator's session is already torn down, this
        # is a no-op.
        try:
            if hasattr(orchestrator, "_shell"):
                await orchestrator._shell(  # type: ignore[attr-defined]
                    "claude_code_error",
                    {"code": "run_turn_failed", "message": str(exc)},
                )
        except Exception:  # noqa: BLE001, S110
            pass


def _now_ms() -> int:
    return int(_monotonic() * 1000)


def _monotonic() -> float:
    return asyncio.get_event_loop().time()


async def run_server(
    socket_path: str | os.PathLike,
    *,
    subscribe: bool = True,
) -> None:
    """Bind the IPC socket and serve forever.

    `subscribe=True` peers (the Tauri shell) receive broadcast events;
    `subscribe=False` peers (the Swift audio bridge) only push audio/
    voice events into the brain.
    """
    path = Path(socket_path)
    if path.exists() or path.is_symlink():
        if _socket_path_alive(path):
            log.warning("assistant.ipc.socket_in_use", path=str(path))
            raise RuntimeError(f"IPC socket already bound at {path}")
        path.unlink()

    publisher = get_publisher()

    async def _handler(reader, writer):
        await _handle_connection(reader, writer, publisher, subscribe=subscribe)

    server = await asyncio.start_unix_server(_handler, path=str(path))
    log.info("assistant.ipc.listening", path=str(path))
    async with server:
        await server.serve_forever()
