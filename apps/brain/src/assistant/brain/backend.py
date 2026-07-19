"""`AgentBackend` Protocol + the factory that returns the configured backend.

The rest of the brain — voice orchestrator, MCP registry, skills, plugins —
depends ONLY on this module. It must never import
`pydantic-ai`, `openai`, or any vendor SDK directly.

Today there is exactly one v0.2 implementation: `PydanticAgentBackend`
(the provider-independent reasoning runtime, ADR-026). The retired
`ClaudeCodeBackend` remains in the tree for reference but is no longer
the default. Adding any future backend is a single new file plus a single
conditional in `get_backend()`. No placeholder backends, no abstract base
class, no NotImplementedError.
"""

from __future__ import annotations

from collections.abc import AsyncIterator
from typing import Protocol

import structlog

from assistant.brain.types import PermissionRequest, StreamEvent, UserTurn

log = structlog.get_logger("assistant.brain.backend")


class AgentBackend(Protocol):
    """The contract every LLM backend implements.

    Lifecycle: `start()` → many `send()`/interrupt → eventually `stop()`.
    `heartbeat()` is called every 15 s to supervise liveness; backends that are
    healthy send a no-op event; backends that are stalled raise.
    """

    name: str

    async def start(self, system_prompt: str, session_id: str | None = None) -> None:
        """Boot the underlying runtime and prepare for `send()`."""

    async def send(self, turn: UserTurn) -> AsyncIterator[StreamEvent]:
        """Stream `StreamEvent`s in response to `turn`. Closes when the agent ends."""

    async def interrupt(self) -> None:
        """Stop the current stream. Used for barge-in."""

    async def heartbeat(self) -> None:
        """Signal liveness. Raises if the backend has stalled."""

    async def stop(self) -> None:
        """Tear down the runtime cleanly."""


def get_backend() -> AgentBackend:
    """Return the configured backend.

    v0.2: always `PydanticAgentBackend`. Adding a future backend means adding
    a new module that implements `AgentBackend` and a single conditional here.
    """
    from assistant.brain.pydantic_backend import PydanticAgentBackend

    log.info("assistant.brain.backend.selected", name="PydanticAgentBackend")
    return PydanticAgentBackend()


__all__ = ["AgentBackend", "get_backend", "PermissionRequest"]
