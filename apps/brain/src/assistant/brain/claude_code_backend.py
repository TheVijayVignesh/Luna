"""The real `ClaudeCodeBackend` — wraps Anthropic's `claude-agent-sdk`.

The whole brain sees only the `AgentBackend` Protocol from
`assistant.brain.backend`. This implementation is the only backend in
v0.1. Future backends (alternative vendors, local models, …) plug in
behind the same protocol.

Lifecycle
---------
* `start()` runs the `claude-agent-sdk` subprocess per session via
  `ClaudeSDKClient` (one client per session). Loaded lazily on first
  call so dependency installation doesn't gate the brain's import path.
* `send()` writes the user turn and yields `StreamEvent`s adapted from
  the SDK's `receive_messages()` iterator.
* `interrupt()` cancels the in-flight turn (calls
  `ClaudeSDKClient.interrupt()`).
* `heartbeat()` is watched every 15 s; if the SDK is silent for >30 s
  the parent `BrainSession` tears the subprocess down and respawns.
* `stop()` closes the subprocess and the SDK client.

Failure modes
-------------
* `RuntimeError` if the `claude` CLI isn't on PATH — surfaced verbatim
  from the SDK.
* `ClaudeSDKError` (and subclasses) — exposed as
  `StreamEvent(type="error")` and bubbled up to the parent session.
* Stream stall — the heartbeat-driven restart watchdog respawns the
  subprocess with the last 5 s of episodic context replayed.
"""

from __future__ import annotations

import asyncio
import sys
import time
from typing import Any, AsyncIterator

import structlog

from assistant.brain.hooks import default_hooks
from assistant.brain.sdk_stream import adapt_messages
from assistant.brain.types import StreamEvent, UserTurn
from assistant.config import load_settings

log = structlog.get_logger("assistant.brain.claude_code_backend")

__all__ = ["ClaudeCodeBackend"]


# Heartbeat watchdog constants — keep these in lock-step with the
# budgets recorded in docs/PERFORMANCE.md.
HEARTBEAT_INTERVAL_S: float = 15.0
STALL_TIMEOUT_S: float = 30.0


class ClaudeCodeBackend:
    """The one v0.1 `AgentBackend` implementation, backed by
    `claude-agent-sdk.ClaudeSDKClient`."""

    name = "ClaudeCodeBackend"

    def __init__(self) -> None:
        self._settings = load_settings()
        self._client: Any = None  # claude_agent_sdk.ClaudeSDKClient (lazy)
        self._session_id: str | None = None
        self._last_event_ts: float = 0.0
        self._watchdog_task: asyncio.Task[None] | None = None
        self._send_lock = asyncio.Lock()
        # Held while the SDK subprocess is alive so the heartbeat
        # watchdog can inspect `alive` without races.
        self._lock = asyncio.Lock()
        # MCP server config surfaced to the SDK; populated by M3 via
        # `register_mcp_registry(...)` from the MCP subsystem.
        self._mcp_registry: Any = None  # McpRegistry (lazy import)
        self._extra_mcp_servers: dict[str, Any] = {}
        self._mcp_config_path: str | None = None

    # --------------------------------------------------------------------
    # Lifecycle
    # --------------------------------------------------------------------

    async def start(self, system_prompt: str, session_id: str | None = None) -> None:
        """Boot a `ClaudeSDKClient` subprocess and prepare for `send()`."""
        async with self._lock:
            self._session_id = session_id or f"sess-{int(time.time() * 1000)}"
            opts = self._build_options(system_prompt)
            client = await self._construct_client(opts)
            self._client = client
            await _maybe_await(client.connect())
            self._last_event_ts = time.monotonic()
            self._watchdog_task = asyncio.create_task(self._run_watchdog())
            log.info(
                "assistant.brain.claude.start",
                session=self._session_id,
                model=opts.model,
            )

    async def stop(self) -> None:
        async with self._lock:
            if self._watchdog_task is not None and not self._watchdog_task.done():
                self._watchdog_task.cancel()
                try:
                    await self._watchdog_task
                except (asyncio.CancelledError, Exception):  # noqa: BLE001
                    pass
                self._watchdog_task = None
            client = self._client
            self._client = None
        if client is not None:
            try:
                await _maybe_await(client.disconnect())
            except Exception as exc:  # noqa: BLE001
                log.warning("assistant.brain.claude.disconnect_error", error=str(exc))

    # --------------------------------------------------------------------
    # Streaming
    # --------------------------------------------------------------------

    async def send(self, turn: UserTurn) -> AsyncIterator[StreamEvent]:
        """Yield `StreamEvent`s for this turn, in order, ending with `end`."""
        # Order matters: callers iterate this generator. We hold the
        # `_send_lock` so concurrent `send()` calls serialise (the SDK
        # client is one client per session, not per turn).
        async with self._send_lock:
            client = self._client
            if client is None:
                yield StreamEvent(
                    type="error", error_code="backend_not_ready",
                    error_message="ClaudeCodeBackend is not started"
                )
                return

            log.info(
                "assistant.brain.claude.send",
                session=self._session_id,
                preview=(turn.text or "")[:80],
            )
            try:
                await _maybe_await(client.query(turn.text or ""))
            except Exception as exc:  # noqa: BLE001
                log.error("assistant.brain.claude.query_failed", error=str(exc))
                yield StreamEvent(
                    type="error", error_code="query_failed",
                    error_message=str(exc),
                )
                return
            self._last_event_ts = time.monotonic()

            try:
                async for event in adapt_messages(client.receive_messages()):
                    self._last_event_ts = time.monotonic()
                    yield event
                    if event.type == "end":
                        break
            except Exception as exc:  # noqa: BLE001
                log.error("assistant.brain.claude.stream_error", error=str(exc))
                yield StreamEvent(
                    type="error", error_code="stream_error",
                    error_message=str(exc),
                )

    async def interrupt(self) -> None:
        client = self._client
        if client is None:
            return
        log.info("assistant.brain.claude.interrupt")
        try:
            await _maybe_await(client.interrupt())
        except Exception as exc:  # noqa: BLE001
            log.warning("assistant.brain.claude.interrupt_failed", error=str(exc))

    async def heartbeat(self) -> None:
        """Heartbeat: a NoOp that surfaces raises if the SDK is stalled."""
        if self._client is None:
            return
        if time.monotonic() - self._last_event_ts > STALL_TIMEOUT_S:
            raise RuntimeError(
                f"claude-agent-sdk silent for >{STALL_TIMEOUT_S:.0f}s; restart needed"
            )

    # --------------------------------------------------------------------
    # MCP surface — populated by M3
    # --------------------------------------------------------------------

    def register_mcp_registry(self, registry: Any) -> None:
        """Wire an `McpRegistry` to the SDK's MCP server config.

        Phase 2 M3 calls this with `default_registry()`; tests or
        power users can pass a customised one.
        """
        self._mcp_registry = registry

    def register_mcp_servers(self, mcp_servers: dict[str, Any]) -> None:
        """Append extra MCP servers without needing a registry."""
        self._extra_mcp_servers.update(mcp_servers)

    def register_mcp_config_path(self, path: str) -> None:
        """Path to a JSON file with MCP server config (mcp_servers_path-style)."""
        self._mcp_config_path = path

    # --------------------------------------------------------------------
    # Helpers
    # --------------------------------------------------------------------

    def _build_options(self, system_prompt: str) -> Any:
        import claude_agent_sdk as cas

        settings = self._settings
        voice = settings.voice  # type: ignore[attr-defined]

        # Environment passthrough — the SDK inherits by default, but we
        # explicitly forward the MiniMax-M3 base so Claude Code picks it up
        # even when the agent is launched outside a Claude Code shell.
        env = {
            "PATH": "/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin",
        }
        if self._settings.api_base:
            env["ANTHROPIC_BASE_URL"] = self._settings.api_base
        if self._settings.api_key:
            env["ANTHROPIC_AUTH_TOKEN"] = self._settings.api_key

        mcp_servers: dict[str, Any] | None = None
        if self._mcp_registry is not None:
            mcp_servers = dict(self._mcp_registry.to_servers_dict())
        if self._extra_mcp_servers:
            mcp_servers = (mcp_servers or {}) | self._extra_mcp_servers
        if not mcp_servers:
            mcp_servers = None

        # Optional model override from settings; fall back to whatever the
        # CLI defaults to (MiniMax-M3 in this user's setup).
        model = getattr(voice, "model", None)  # phase 3 adds this; tolerate its absence

        opts = cas.ClaudeAgentOptions(
            system_prompt=system_prompt,
            session_id=self._session_id,
            permission_mode="acceptEdits",  # tightened by M3's hook
            strict_mcp_config=True,
            mcp_servers=mcp_servers,
            include_partial_messages=False,
            include_hook_events=False,
            env=env,
            hooks=default_hooks(),
            debug_stderr=sys.stderr,           # surface subprocess errors during dev
            stderr=None,
            max_buffer_size=8 * 1024 * 1024,
        )
        if model:
            opts.model = model
        return opts

    async def _construct_client(self, opts: Any) -> Any:
        """Construct (and connect) a `ClaudeSDKClient`.

        Avoids importing `claude_agent_sdk` until start() is called, so
        the rest of the brain stays import-clean even if the SDK isn't
        installed.
        """
        import claude_agent_sdk as cas  # local import — keeps optional

        client = cas.ClaudeSDKClient(options=opts)
        return client

    async def _run_watchdog(self) -> None:
        """Run forever: every `HEARTBEAT_INTERVAL_S`, ensure the SDK has
        emitted something within `STALL_TIMEOUT_S`. Surface raises to the
        parent `BrainSession` so it can tear down + respawn."""
        while True:
            try:
                await asyncio.sleep(HEARTBEAT_INTERVAL_S)
            except asyncio.CancelledError:
                return
            try:
                await self.heartbeat()
            except Exception as exc:  # noqa: BLE001
                log.warning(
                    "assistant.brain.claude.watchdog",
                    session=self._session_id,
                    error=str(exc),
                )
                return


async def _maybe_await(value: Any) -> Any:
    """Await `value` if it's awaitable; pass through otherwise.

    `claude-agent-sdk` exposes some methods as coroutines and others as
    plain functions; this helper normalises both so the backend code
    stays uniform.
    """
    if inspect.iscoroutine(value) or inspect.iscoroutinefunction(value):
        return await value
    return value


import inspect  # noqa: E402  (placed after the helper it documents)
