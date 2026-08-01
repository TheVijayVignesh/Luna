"""Tests for the Phase 5.5 PydanticAI-backed reasoning backend.

Covers the parts that don't require a live network:
  * the streaming `<think>` stripper (reasoning-model output hygiene),
  * StreamEvent adaptation from a fake pydantic-ai `run_stream` result,
  * clean cancellation (barge-in) and error surfacing,
  * the provider-agnostic MCP toolset construction from a registry.
"""

from __future__ import annotations

import asyncio
from types import SimpleNamespace
from typing import Any, AsyncIterator, Callable

import pytest

from assistant.brain.pydantic_backend import (
    PydanticAgentBackend,
    _ThinkStripper,
)
from assistant.brain.types import StreamEvent, UserTurn


# ---------------------------------------------------------------------------
# _ThinkStripper
# ---------------------------------------------------------------------------


def _feed_all(stripper: _ThinkStripper, deltas: list[str]) -> str:
    return "".join(stripper.feed(d) for d in deltas)


def test_think_stripper_removes_inline_think_block() -> None:
    out = _feed_all(_ThinkStripper(), ["<think>user says hi</think>Hello!"])
    assert out == "Hello!"


def test_think_stripper_keeps_text_before_and_after() -> None:
    out = _feed_all(_ThinkStripper(), ["Pre. <think>x</think> Post."])
    assert out == "Pre.  Post."


def test_think_stripper_handles_tag_split_across_deltas() -> None:
    s = _ThinkStripper()
    # `<th` / `ink>` split across tokens
    parts = s.feed("Pre <th")
    parts += s.feed("ink>inner text</thi")
    parts += s.feed("nk> Post")
    assert parts == "Pre  Post"


def test_think_stripper_handles_unicode_inside() -> None:
    out = _feed_all(_ThinkStripper(), ["<think>🤔 internal</think>Visible"])
    assert out == "Visible"


def test_think_stripper_no_think_returns_text() -> None:
    out = _feed_all(_ThinkStripper(), ["plain text"])
    assert out == "plain text"


def test_think_stripper_unclosed_think_drops_to_end() -> None:
    s = _ThinkStripper()
    out = s.feed("<think>never closed")
    assert out == ""
    # A partial close tag at the buffer end is retained, not emitted.
    s2 = _ThinkStripper()
    out = s2.feed("<think>abc</")
    assert out == ""


def test_think_stripper_multiple_blocks() -> None:
    out = _feed_all(_ThinkStripper(), ["<think>a</think>1<think>b</think>2"])
    assert out == "12"


# ---------------------------------------------------------------------------
# Fakes
# ---------------------------------------------------------------------------


class _FakeRunStream:
    """Mimics `StreamedRunResult`: stream_text(delta=True), new_messages(),
    all_messages()."""

    def __init__(
        self,
        deltas: list[str],
        new_messages: list[Any] | None = None,
    ) -> None:
        self._deltas = deltas
        self._new = new_messages or []
        self._all = [SimpleNamespace(kind="request", parts=[])] + self._new

    async def stream_text(self, *, delta: bool = False, debounce_by: float | None = 0.1):
        for d in self._deltas:
            yield d

    def new_messages(self) -> list[Any]:
        return self._new

    def all_messages(self) -> list[Any]:
        return self._all


class _FakeAgent:
    """Mimics the pydantic-ai Agent surface the backend touches."""

    def __init__(self, run: _FakeRunStream) -> None:
        self._run = run
        self.closed = False

    def run_stream(self, text: str, *, message_history: list[Any] | None = None, model_settings: dict[str, Any] | None = None):
        async def _cm():
            yield self._run

        return _AsyncContextManager(_cm)

    async def aclose(self) -> None:
        self.closed = True


class _AsyncContextManager:
    def __init__(self, gen_factory: Callable[[], AsyncIterator[Any]]) -> None:
        self._gen_factory = gen_factory

    async def __aenter__(self):
        self._gen = self._gen_factory()
        return await self._gen.__anext__()

    async def __aexit__(self, *exc: Any) -> None:
        try:
            await self._gen.aclose()
        except Exception:  # noqa: BLE001
            pass


def _fake_settings(*, api_key: str = "test-key") -> SimpleNamespace:
    return SimpleNamespace(
        llm=SimpleNamespace(
            api_key=api_key,
            base_url="https://api.minimax.io/v1",
            model="MiniMax-M3",
            max_history_messages=8,
            disable_thinking=True,
        )
    )


def _make_backend(run: _FakeRunStream) -> PydanticAgentBackend:
    backend = PydanticAgentBackend(settings=_fake_settings())
    backend._agent = _FakeAgent(run)
    return backend


async def _drain(stream: AsyncIterator[StreamEvent]) -> list[StreamEvent]:
    return [ev async for ev in stream]


# ---------------------------------------------------------------------------
# Backend send() adaptation
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_send_adapts_text_deltas_and_end() -> None:
    backend = _make_backend(_FakeRunStream(deltas=["Hel", "lo!"]))
    events = [ev async for ev in backend.send(UserTurn(text="hi"))]
    assert [e.type for e in events] == ["text_delta", "text_delta", "end"]
    assert "".join(e.text or "" for e in events) == "Hello!"


@pytest.mark.asyncio
async def test_send_strips_thinking_from_text_deltas() -> None:
    backend = _make_backend(
        _FakeRunStream(deltas=["<think>why</think>", "Answer: 4"])
    )
    events = [ev async for ev in backend.send(UserTurn(text="q"))]
    spoken = "".join(e.text or "" for e in events)
    assert "<think>" not in spoken
    assert "why" not in spoken
    assert "Answer: 4" in spoken


@pytest.mark.asyncio
async def test_send_empty_turn_yields_end() -> None:
    backend = _make_backend(_FakeRunStream(deltas=["x"]))
    events = [ev async for ev in backend.send(UserTurn(text="   "))]
    assert [e.type for e in events] == ["end"]


@pytest.mark.asyncio
async def test_send_unstarted_backend_errors() -> None:
    backend = PydanticAgentBackend(settings=_fake_settings())
    events = [ev async for ev in backend.send(UserTurn(text="hi"))]
    assert events[0].type == "error"
    assert events[0].error_code == "backend_not_ready"


@pytest.mark.asyncio
async def test_send_persists_message_history() -> None:
    fake = _FakeRunStream(deltas=["hello"], new_messages=[SimpleNamespace(kind="response")])
    backend = _make_backend(fake)
    async for _ in backend.send(UserTurn(text="hi")):
        pass
    assert len(backend._messages) >= 1


@pytest.mark.asyncio
async def test_interrupt_cancels_in_flight_stream() -> None:
    """Barge-in: interrupt() must stop the stream and yield an `interrupt`
    event (clean, not an exception)."""
    backend = _make_backend(
        _FakeRunStream(deltas=["one", "two", "three"])
    )

    types: list[str] = []
    async for event in backend.send(UserTurn(text="hi")):
        types.append(event.type)
        if event.type == "text_delta":
            # Simulate the shell's barge-in after the first token.
            await backend.interrupt()
    # The first delta streams, then interrupt fires → clean `interrupt` event.
    assert "text_delta" in types
    assert "interrupt" in types
    assert "end" not in types


@pytest.mark.asyncio
async def test_stop_closes_agent() -> None:
    fake = _FakeRunStream(deltas=["hi"])
    agent = _FakeAgent(fake)
    backend = _make_backend(fake)
    backend._agent = agent
    await backend.stop()
    assert agent.closed is True


# ---------------------------------------------------------------------------
# MCP toolset construction
# ---------------------------------------------------------------------------


class _FakeMcpServer:
    def __init__(self, name: str, command: str, args: list[str]) -> None:
        self.name = name

    def to_sdk_config(self) -> dict[str, Any]:
        return {"command": "uvx", "args": ["macos-automator-mcp@latest"]}


class _FakeRegistry:
    def __init__(self, servers: dict[str, Any]) -> None:
        self._servers = servers

    def to_servers_dict(self) -> dict[str, Any]:
        return {n: s.to_sdk_config() for n, s in self._servers.items()}


def test_build_toolsets_skips_missing_command() -> None:
    backend = PydanticAgentBackend(settings=_fake_settings())
    toolsets = backend._build_toolsets()
    assert toolsets == []


def test_build_toolsets_constructs_for_configured_server() -> None:
    backend = PydanticAgentBackend(settings=_fake_settings())
    backend.register_mcp_servers({
        "apple": {"command": "uvx", "args": ["macos-automator-mcp@latest"]}
    })
    toolsets = backend._build_toolsets()
    assert len(toolsets) == 1


@pytest.mark.asyncio
async def test_prune_unreachable_toolsets_drops_failing_server() -> None:
    """An MCP server that can't start must NOT abort the brain — it is
    dropped at boot and the conversation proceeds without its tools."""
    backend = PydanticAgentBackend(settings=_fake_settings())
    backend.register_mcp_servers({
        "definitely_not_installed": {"command": "definitely-not-a-real-cmd-xyz", "args": []}
    })
    toolsets = backend._build_toolsets()
    assert len(toolsets) == 1
    kept = await backend._prune_unreachable_toolsets(toolsets)
    assert kept == []
