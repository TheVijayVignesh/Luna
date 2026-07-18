"""In-process broadcast bus the brain uses to fan events out to all
Tauri-shell subscribers.

Each shell connection registers itself on connect and is removed on
disconnect. The orchestrator publishes events from the audio bridge
(VadState / WakeWord / SttPartial / SttFinal) onto this bus.
"""

from __future__ import annotations

import asyncio
from dataclasses import dataclass, field
from typing import TYPE_CHECKING

import structlog

if TYPE_CHECKING:
    from assistant.brain.types import Message

log = structlog.get_logger("assistant.ipc.publisher")


@dataclass
class _Subscriber:
    id: str
    max_queue: int = 256
    queue: asyncio.Queue = field(init=False)
    alive: bool = True

    def __post_init__(self) -> None:
        self.queue = asyncio.Queue(maxsize=self.max_queue)


class Publisher:
    """Per-shell subscriber fan-out. Bounded queue per subscriber keeps a
    slow consumer from blocking the audio pipeline."""

    def __init__(self, *, max_queue: int = 256) -> None:
        self._subscribers: dict[str, _Subscriber] = {}
        self._lock = asyncio.Lock()
        self._max_queue = max_queue

    async def subscribe(self) -> _Subscriber:
        import uuid

        async with self._lock:
            sub = _Subscriber(id=uuid.uuid4().hex, max_queue=self._max_queue)
            self._subscribers[sub.id] = sub
            log.debug("assistant.ipc.publisher.subscribe", id=sub.id, total=len(self._subscribers))
            return sub

    async def unsubscribe(self, subscriber_id: str) -> None:
        async with self._lock:
            sub = self._subscribers.pop(subscriber_id, None)
        if sub is not None:
            log.debug("assistant.ipc.publisher.unsubscribe", id=subscriber_id)

    async def publish(self, message: Message) -> None:
        """Send `message` to every subscriber. Non-blocking: drop on full queue."""

        # Snapshot under lock; then write to queues without holding it.
        async with self._lock:
            subs = list(self._subscribers.values())
            total = len(subs)

        if total:
            log.info(
                "assistant.ipc.publisher.publish",
                type=message.root.type,
                total=total,
            )

        for sub in subs:
            if not sub.alive:
                continue
            try:
                sub.queue.put_nowait(message)
            except asyncio.QueueFull:
                log.warning(
                    "assistant.ipc.publisher.queue_full",
                    id=sub.id,
                    max=self._max_queue,
                )
                # Drop the oldest to keep latency low; correctness beats history.
                try:
                    _ = sub.queue.get_nowait()
                    sub.queue.put_nowait(message)
                except Exception:  # noqa: BLE001, S110
                    pass
        log.debug("assistant.ipc.publisher.publish", type=message.root.type, total=total)

    async def stream(self, subscriber_id: str):
        """Async-iterate messages for a given subscriber until it disconnects.

        Critical: this generator must NOT hold `self._lock` during
        iteration — `publish()` also wants the lock, and a deadlock
        would otherwise occur between the pump task and any publish.
        """
        sub = self._subscribers.get(subscriber_id)
        if sub is None:
            return
        while sub.alive:
            try:
                msg = await asyncio.wait_for(sub.queue.get(), timeout=1.0)
            except TimeoutError:
                continue
            yield msg

    def subscriber_count(self) -> int:
        return len(self._subscribers)

    async def mark_dead(self, subscriber_id: str) -> None:
        async with self._lock:
            sub = self._subscribers.get(subscriber_id)
        if sub is not None:
            sub.alive = False


_publisher: Publisher | None = None


def get_publisher() -> Publisher:
    """Process-wide singleton."""
    global _publisher
    if _publisher is None:
        _publisher = Publisher()
    return _publisher
