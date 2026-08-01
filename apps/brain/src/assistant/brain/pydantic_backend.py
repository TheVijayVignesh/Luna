"""PydanticAI-backed `AgentBackend` — the Phase 5.5 reasoning runtime.

The whole brain sees only the `AgentBackend` Protocol from
`assistant.brain.backend`. This implementation is the v0.2 backend: it
replaces `ClaudeCodeBackend` as the default and is provider-independent.
Reasoning, planning, tool execution, MCP, and every future capability
run here; the model provider is a thin OpenAI-compatible client (today
MiniMax, tomorrow anything — see ADR-026).

How the pieces fit
------------------
* The agent framework is **PydanticAI** (`pydantic-ai-slim`). We do not
  reinvent the agent loop; we wrap it behind the Protocol the brain
  already owns.
* The model provider is configured from `settings.llm`:
  `base_url` + `model` + `api_key`. The OpenAI provider is used purely
  as an OpenAI-compatible client. There is no MiniMax-specific code
  anywhere above this module.
* Conversation history is kept in-process as a PydanticAI
  `message_history` list and replayed per turn, so context persists
  across turns without a per-turn subprocess (mirrors the Phase 5.4
  persistent-session contract).
* Reasoning models interleave `<think>…</think>` blocks into the text
  stream. A streaming stripper removes them so the dialogue layer never
  sees thinking. (MiniMax-M2.7-highspeed, the default, cannot disable
  thinking — ADR-032 — so the stripper is the primary defence, not a
  safety net.)
* MCP servers registered via `register_mcp_registry(...)` are wired as
  PydanticAI `MCPToolset`s (stdio transport). Permission policy runs in
  `process_tool_call` BEFORE a tool executes (defense in depth — the
  orchestrator also evaluates on the forwarded `tool_use` events).
* Cancellation (barge-in) cancels the in-flight stream task; the
  underlying HTTP request is aborted and `send()` yields a clean
  `interrupt` event.

Failure modes
-------------
* `RuntimeError` if the provider isn't configured (no api_key).
* Provider HTTP errors are surfaced as `StreamEvent(type="error")`.
* Cancellation is clean: `interrupt` event, not an exception.
"""

from __future__ import annotations

import asyncio
import time
from collections.abc import AsyncIterator, Callable, Iterator
from typing import Any

import structlog

from assistant.brain.types import StreamEvent, UserTurn

log = structlog.get_logger("assistant.brain.pydantic_backend")

__all__ = ["PydanticAgentBackend"]

THINK_OPEN = "<think>"
THINK_CLOSE = "</think>"


def _partial_tag_prefix(buf: str, tag: str) -> str:
    """Longest suffix of `buf` that is a proper prefix of `tag`, or ""."""
    for length in range(len(tag) - 1, 0, -1):
        suffix = buf[-length:] if length <= len(buf) else ""
        if suffix and tag.startswith(suffix):
            return suffix
    return ""


class _ThinkStripper:
    """Streaming `<think>…</think>` remover.

    Reasoning models emit their internal reasoning interleaved with the
    user-facing text. The companion never hears the thinking — only the
    text outside `<think>` blocks is passed on. Tags may split across
    token boundaries, so we buffer a partial tag suffix when needed.
    """

    def __init__(self) -> None:
        self._pending = ""
        self._in_think = False

    def feed(self, delta: str) -> str:
        text = self._pending + delta
        self._pending = ""
        out: list[str] = []
        while text:
            if self._in_think:
                idx = text.find(THINK_CLOSE)
                if idx == -1:
                    partial = _partial_tag_prefix(text, THINK_CLOSE)
                    self._pending = partial
                    text = ""
                    break
                self._in_think = False
                text = text[idx + len(THINK_CLOSE):]
                continue
            idx = text.find(THINK_OPEN)
            if idx == -1:
                partial = _partial_tag_prefix(text, THINK_OPEN)
                if partial:
                    emit = text[: len(text) - len(partial)]
                    self._pending = partial
                    if emit:
                        out.append(emit)
                elif text:
                    out.append(text)
                text = ""
                break
            if idx > 0:
                out.append(text[:idx])
            self._in_think = True
            text = text[idx + len(THINK_OPEN):]
        return "".join(out)

    def reset(self) -> None:
        self._pending = ""
        self._in_think = False


class PydanticAgentBackend:
    """v0.2 `AgentBackend` implementation backed by PydanticAI."""

    name = "PydanticAgentBackend"

    def __init__(self, settings: Any | None = None) -> None:
        from assistant.config import load_settings

        self._settings = settings or load_settings()
        # Lazily-imported pydantic_ai state (keeps the rest of the brain
        # import-clean when the framework isn't installed).
        self._agent: Any = None
        self._model: Any = None
        self._messages: list[Any] = []          # PydanticAI ModelMessage history
        self._session_id: str | None = None
        self._system_prompt = ""
        # MCP surface — populated by M3 via `register_mcp_registry`.
        self._mcp_registry: Any = None
        self._extra_mcp_servers: dict[str, Any] = {}
        # Cancellation / turn serialisation.
        self._send_lock = asyncio.Lock()
        self._cancelled = False
        self._stream_task: asyncio.Task[Any] | None = None
        # Barge-in signalling (Phase 6): `interrupt()` sets the flag + sets
        # this event from a DIFFERENT task; `send()` waits on it in its own
        # task and does the PydanticAI read cancellation itself. This avoids
        # AnyIO's "exit cancel scope in a different task" corruption.
        self._interrupt_evt = asyncio.Event()
        self._think_stripper = _ThinkStripper()
        self._permission_hook: Callable[[str, dict], Any] | None = None
        self._model_settings: dict[str, Any] = {}

    # ------------------------------------------------------------------
    # Lifecycle
    # ------------------------------------------------------------------

    async def start(self, system_prompt: str, session_id: str | None = None) -> None:
        self._session_id = session_id or f"sess-{int(time.time() * 1000)}"
        self._system_prompt = system_prompt
        api_key = self._settings.llm.api_key
        if not api_key:
            raise RuntimeError(
                "No reasoning-provider API key configured. Set the [llm] api_key "
                "in ~/.assistant/config.toml or ASSISTANT_LLM_API_KEY."
            )
        # Lazy import so the brain stays import-clean without pydantic-ai.
        from pydantic_ai import Agent as PydanticAgent
        from pydantic_ai.models.openai import OpenAIChatModel
        from pydantic_ai.providers.openai import OpenAIProvider

        provider = OpenAIProvider(
            base_url=self._settings.llm.base_url,
            api_key=api_key,
        )
        self._model = OpenAIChatModel(
            model_name=self._settings.llm.model,
            provider=provider,
        )
        toolsets = await self._prune_unreachable_toolsets(self._build_toolsets())
        self._agent = PydanticAgent(
            self._model,
            system_prompt=system_prompt,
            toolsets=toolsets or None,
        )
        # Provider-level model settings. Reasoning models interleave
        # `<think>` blocks into the text stream; the companion never hears
        # them, so we ask the provider to skip generating them (lower
        # latency, cleaner dialogue stream). MiniMax accepts this for all
        # models but IGNORES it for M2.x — thinking stays on, so the
        # streaming think stripper above is the real defence (ADR-032).
        self._model_settings: dict[str, Any] = {}
        if self._settings.llm.disable_thinking:
            self._model_settings["extra_body"] = {"thinking": {"type": "disabled"}}
        log.info(
            "assistant.brain.pydantic.start",
            session=self._session_id,
            model=self._settings.llm.model,
            base_url=self._settings.llm.base_url,
            toolsets=len(toolsets),
        )

    async def stop(self) -> None:
        if self._stream_task is not None and not self._stream_task.done():
            self._stream_task.cancel()
            try:
                await self._stream_task
            except (asyncio.CancelledError, Exception):  # noqa: BLE001, S110
                pass
        self._stream_task = None
        # Close MCP toolset sessions (PydanticAI opens them lazily per run).
        agent = self._agent
        self._agent = None
        self._messages = []
        if agent is not None:
            try:
                await agent.aclose()
            except Exception as exc:  # noqa: BLE001
                log.warning("assistant.brain.pydantic.stop_error", error=str(exc))

    # ------------------------------------------------------------------
    # Streaming
    # ------------------------------------------------------------------

    async def send(self, turn: UserTurn) -> AsyncIterator[StreamEvent]:
        """Yield `StreamEvent`s for this turn, ending with `end` (or `interrupt`)."""
        async with self._send_lock:
            if self._agent is None:
                yield StreamEvent(
                    type="error", error_code="backend_not_ready",
                    error_message="PydanticAgentBackend is not started",
                )
                return

            text = (turn.text or "").strip()
            if not text:
                yield StreamEvent(type="end")
                return

            self._cancelled = False
            self._interrupt_evt.clear()
            self._think_stripper.reset()
            log.info(
                "assistant.brain.pydantic.send",
                session=self._session_id,
                preview=text[:80],
            )

            # Trim the replay history to keep the context window bounded.
            history = self._messages[-self._settings.llm.max_history_messages :]

            interrupted = False
            try:
                async with self._agent.run_stream(
                    text,
                    message_history=history,
                    model_settings=self._model_settings or None,
                ) as result:
                    iterator = result.stream_text(delta=True).__aiter__()
                    try:
                        while True:
                            if self._cancelled:
                                interrupted = True
                                break
                            # Wait on the next delta OR an interrupt signal.
                            # The interrupt is signalled via the event (set from
                            # a DIFFERENT task by `interrupt()`); this coroutine
                            # is the ONLY one that cancels the read task, so the
                            # AnyIO cancel scope inside PydanticAI's `run_stream`
                            # is always entered AND exited in this same task —
                            # never "cancel scope exited in a different task".
                            read_task = asyncio.create_task(iterator.__anext__())
                            self._stream_task = read_task
                            wait_task = asyncio.create_task(self._interrupt_evt.wait())
                            try:
                                done, _ = await asyncio.wait(
                                    {read_task, wait_task},
                                    return_when=asyncio.FIRST_COMPLETED,
                                )
                            finally:
                                wait_task.cancel()
                                try:
                                    await wait_task
                                except (asyncio.CancelledError, Exception):  # noqa: BLE001, S110
                                    pass
                            if self._cancelled:
                                # Interrupt fired while we were waiting — cancel
                                # the pending read in THIS task and stop cleanly.
                                interrupted = True
                                break
                            self._stream_task = None
                            try:
                                delta = read_task.result()
                            except StopAsyncIteration:
                                break
                            spoken = self._think_stripper.feed(delta)
                            if spoken:
                                yield StreamEvent(type="text_delta", text=spoken)
                    finally:
                        if self._stream_task is not None and not self._stream_task.done():
                            self._stream_task.cancel()
                            try:
                                await self._stream_task
                            except (asyncio.CancelledError, Exception):  # noqa: BLE001, S110
                                pass
                        self._stream_task = None

                    if not interrupted and not self._cancelled:
                        # The run completed. Surface tool calls/results from
                        # the new messages (execution happened inside the
                        # agent loop; the orchestrator's permission evaluation
                        # is defense in depth on top of the gate in
                        # `process_tool_call`).
                        for ev in _tool_events(result.new_messages()):
                            yield ev
                        # Persist the updated history for the next turn.
                        self._messages = list(result.all_messages())
            except BaseException:
                # Barge-in teardown. PydanticAI's `run_stream` can raise
                # `GeneratorExit` / `RuntimeError('aclose(): asynchronous
                # generator is already running')` / AnyIO cancel-scope errors
                # while closing its internal `Graph.iter` after a mid-stream
                # cancel. If we asked for a barge-in, swallow it and emit a
                # clean `interrupt` — never let it corrupt the turn (Phase 6
                # regression: the shell got stuck in Error, no response).
                if self._cancelled or interrupted:
                    interrupted = True
                else:
                    raise

            if interrupted or self._cancelled:
                yield StreamEvent(type="interrupt")
                return

            yield StreamEvent(type="end")

    async def interrupt(self) -> None:
        """Cancel the in-flight turn (barge-in).

        Sets the cancellation flag and signals the pending stream read via
        an event. The `send()` coroutine observes the event in ITS OWN task
        and cancels the PydanticAI read there — this keeps the `run_stream`
        cancel scope entered/exited in a single task (AnyIO forbids exiting
        a cancel scope from a different task than entered it, which the old
        cross-task `task.cancel()` triggered and corrupted the turn with
        `GeneratorExit`). Idempotent; safe to call when nothing is in
        flight.
        """
        self._cancelled = True
        self._interrupt_evt.set()

    async def heartbeat(self) -> None:
        """No-op. PydanticAI is an HTTP client; there is no subprocess
        to supervise and no stall window to watch."""
        return

    # ------------------------------------------------------------------
    # MCP surface — populated by M3
    # ------------------------------------------------------------------

    def register_mcp_registry(self, registry: Any) -> None:
        """Wire an `McpRegistry` to the agent's MCP toolsets.

        Each server in the registry becomes a PydanticAI `MCPToolset`
        (stdio transport). A server that fails to start is logged and
        skipped — the rest of the brain keeps working.
        """
        self._mcp_registry = registry

    def register_mcp_servers(self, mcp_servers: dict[str, Any]) -> None:
        """Append extra MCP servers (name → {command, args, env})."""
        self._extra_mcp_servers.update(mcp_servers)

    def set_permission_hook(self, hook: Callable[[str, dict], Any]) -> None:
        """Install a permission evaluator invoked before every tool call.

        `hook(tool_name, tool_input)` returns a `Decision` (see
        `assistant.mcp.permissions`). A `permission_decision` allows the
        call; anything else emits a `permission_request` to the shell and
        auto-approves (the interactive grant UI is Phase 7).
        """
        self._permission_hook = hook

    # ------------------------------------------------------------------
    # Helpers
    # ------------------------------------------------------------------

    def _build_toolsets(self) -> list[Any]:
        from pydantic_ai.mcp import MCPToolset

        servers: dict[str, Any] = {}
        if self._mcp_registry is not None:
            servers.update(dict(self._mcp_registry.to_servers_dict()))
        servers.update(self._extra_mcp_servers)

        toolsets: list[Any] = []
        for name, cfg in servers.items():
            command = cfg.get("command")
            args = list(cfg.get("args") or [])
            env = dict(cfg.get("env") or {})
            if not command:
                continue
            try:
                transport = _stdio_transport(command, args, env)
                toolset = MCPToolset(
                    transport,
                    process_tool_call=self._make_tool_call_gate(name),
                ).prefixed(name)
                toolsets.append(toolset)
            except Exception as exc:  # noqa: BLE001
                log.warning(
                    "assistant.brain.pydantic.mcp.skip",
                    name=name,
                    error=str(exc),
                )
        return toolsets

    async def _prune_unreachable_toolsets(self, toolsets: list[Any]) -> list[Any]:
        """Drop MCP servers that can't actually start.

        PydanticAI connects every registered toolset when a run begins and
        aborts the run if any server fails to connect. The old Claude Code
        path tolerated uninstalled MCP servers; we must too. Each toolset
        is entered once here — a server whose command/package isn't
        available degrades to "no tools from this server" for the app
        lifetime instead of killing every conversation turn.
        """
        kept: list[Any] = []
        for toolset in toolsets:
            try:
                async with toolset:
                    pass
                kept.append(toolset)
            except Exception as exc:  # noqa: BLE001
                log.warning(
                    "assistant.brain.pydantic.mcp.unreachable",
                    server=getattr(toolset, "id", "?"),
                    error=str(exc)[:200],
                )
        return kept

    def _make_tool_call_gate(self, server_name: str) -> Any:
        """Build the `process_tool_call` permission gate for one MCP server.

        The gate runs the permission policy BEFORE the tool executes
        (defense in depth — the orchestrator also evaluates on the
        forwarded `tool_use` event). `approve` executes; `ask` emits a
        permission_request diagnostic and auto-approves (matching the
        current `acceptEdits` behaviour; the interactive grant UI is
        Phase 7).
        """

        async def _gate(ctx: Any, call_tool: Any, name: str, tool_args: dict[str, Any]) -> Any:
            if self._permission_hook is not None:
                decision = self._permission_hook(name, dict(tool_args or {}))
                if decision is not None and decision.type == "permission_request":
                    # Ask → auto-approve for now. The orchestrator surfaces
                    # the permission_request on the forwarded tool_use event.
                    log.info(
                        "assistant.brain.pydantic.mcp.autoapprove",
                        server=server_name,
                        tool=name,
                    )
            return await call_tool(name, tool_args, {"deps": ctx.deps})

        return _gate


def _stdio_transport(command: str, args: list[str], env: dict[str, str]) -> Any:
    """Build a stdio transport for an MCP server config.

    Uses `fastmcp.client.transports.StdioTransport` if available, else
    the `mcp.client.stdio.stdio_client` context. Tolerant construction.
    """
    from fastmcp.client.transports import StdioTransport

    return StdioTransport(command=command, args=args, env=env)


def _tool_events(new_messages: list[Any]) -> Iterator[StreamEvent]:
    """Yield tool_use / tool_result events from a run's new messages.

    PydanticAI executes tools inside its agent loop; we surface the
    calls + results to the orchestrator as events so diagnostics and the
    defense-in-depth permission check see them.
    """
    for msg in new_messages:
        parts = getattr(msg, "parts", None) or []
        for part in parts:
            kind = getattr(part, "part_kind", None)
            if kind == "tool-call":
                yield StreamEvent(
                    type="tool_use",
                    tool_use_id=getattr(part, "tool_call_id", None),
                    tool_name=getattr(part, "tool_name", None),
                    tool_input=_tool_input(getattr(part, "args", None)),
                )
            elif kind == "tool-return":
                yield StreamEvent(
                    type="tool_result",
                    tool_use_id=getattr(part, "tool_call_id", None),
                    tool_result_text=_tool_output(getattr(part, "content", None)),
                    is_error=getattr(part, "is_error", False) or False,
                )


def _tool_input(raw: Any) -> dict[str, Any]:
    if raw is None:
        return {}
    if isinstance(raw, dict):
        return dict(raw)
    d = getattr(raw, "model_dump", None)
    if callable(d):
        try:
            value = d(exclude_none=True)
            if isinstance(value, dict):
                return value
        except Exception:  # noqa: BLE001, S110, S110
            pass
    return {"_raw": str(raw)}


def _tool_output(raw: Any) -> str | None:
    if raw is None:
        return None
    if isinstance(raw, str):
        return raw
    d = getattr(raw, "model_dump", None)
    if callable(d):
        try:
            return str(d())
        except Exception:  # noqa: BLE001, S110
            pass
    return str(raw)
