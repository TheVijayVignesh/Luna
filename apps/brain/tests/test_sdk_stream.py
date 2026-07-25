"""Tests for the claude-agent-sdk message adapter.

We construct mock SDK message objects (matching the `claude_agent_sdk`
schema) and verify our `StreamEvent` shape.
"""

from __future__ import annotations

from types import SimpleNamespace

import pytest

from assistant.brain.sdk_stream import _adapt_one
from assistant.brain.types import StreamEvent


# -- helpers --------------------------------------------------------------


_TYPE_CACHE: dict[str, type] = {}


def _msg_type(name: str) -> type:
    """Return a dynamically-built class whose `__name__` is `name`."""
    cls = _TYPE_CACHE.get(name)
    if cls is None:
        cls = type(name, (), {})
        _TYPE_CACHE[name] = cls
    return cls


def _message(name: str = "Message", **attrs):
    """Build a mock SDK envelope (AssistantMessage/ResultMessage/...)."""
    inst = _msg_type(name).__new__(_msg_type(name))
    inst.__dict__.update(attrs)
    return inst


def _block(block_name: str, **attrs):
    """Build a mock content block (TextBlock, ToolUseBlock, ...)."""
    inst = _msg_type(block_name).__new__(_msg_type(block_name))
    inst.__dict__.update(attrs)
    return inst


# Maintain backward compat with earlier block-by-name helper.
def block(name: str, **attrs):  # noqa: D401  — local helper
    return _block(name, **attrs)


# -- block-level ----------------------------------------------------------


def test_text_block_emits_text_delta() -> None:
    msg = _block("TextBlock", text="hello world")
    events = list(_adapt_one(msg))
    assert len(events) == 1
    assert events[0].type == "text_delta"
    assert events[0].text == "hello world"


def test_thinking_block_emits_thinking_delta() -> None:
    msg = _block("ThinkingBlock", text="…maybe I should…")
    events = list(_adapt_one(msg))
    assert events[0].type == "thinking_delta"
    assert events[0].thinking == "…maybe I should…"


def test_tool_use_block_emits_tool_use_with_normalised_input() -> None:
    msg = _block(
        "ToolUseBlock",
        id="tool-1", name="apple_run_applescript",
        input={"script": 'tell application "Finder" to get name of front window\n'},
    )
    events = list(_adapt_one(msg))
    assert events[0].type == "tool_use"
    assert events[0].tool_use_id == "tool-1"
    assert events[0].tool_name == "apple_run_applescript"
    assert events[0].tool_input["script"].startswith("tell application")


def test_tool_use_block_accepts_pydantic_style_input() -> None:
    """`input` may be a pydantic model or stringified JSON."""

    class PydanticStyle:
        def model_dump(self, exclude_none=True):
            return {"path": "/tmp/x", "mode": "ro"}

    msg = _block("ToolUseBlock", id="t1", name="read_file", input=PydanticStyle())
    events = list(_adapt_one(msg))
    assert events[0].tool_input == {"path": "/tmp/x", "mode": "ro"}


def test_tool_result_block_emits_tool_result() -> None:
    msg = _block(
        "ToolResultBlock",
        tool_use_id="tool-1",
        content="success",
        is_error=False,
    )
    events = list(_adapt_one(msg))
    assert events[0].type == "tool_result"
    assert events[0].tool_use_id == "tool-1"
    assert events[0].tool_result_text == "success"
    assert events[0].is_error is False


def test_result_message_emits_end() -> None:
    msg = _message(
        "ResultMessage",
        subtype="success", duration_ms=1000, duration_api_ms=800,
        is_error=False, num_turns=1, session_id="s1",
    )
    events = list(_adapt_one(msg))
    assert len(events) == 1
    assert events[0].type == "end"


def test_assistant_message_streams_each_content_block() -> None:
    text_block = _block("TextBlock", text="hello ")
    tool_block = _block("ToolUseBlock", id="t1", name="read_file", input={"path": "/x"})
    msg = _message("AssistantMessage", content=[text_block, tool_block])
    events = list(_adapt_one(msg))
    assert [e.type for e in events] == ["text_delta", "tool_use"]
    assert events[0].text == "hello "
    assert events[1].tool_use_id == "t1"


def test_api_error_emits_error_event() -> None:
    msg = _message(error=SimpleNamespace(type="rate_limit_error", message="too many reqs"))
    events = list(_adapt_one(msg))
    assert events[0].type == "error"
    assert events[0].error_code == "rate_limit_error"
    assert "too many reqs" in events[0].error_message


def test_unknown_message_type_is_silently_dropped() -> None:
    msg = _message(subtype="weird_unsupported_subtype")
    events = list(_adapt_one(msg))
    assert events == []


# -- integration: full SDK send stream -------------------------------------


@pytest.mark.asyncio
async def test_full_send_adapter_stream() -> None:
    """Synthesise a typical CLI response and adapt end-to-end."""
    from assistant.brain.sdk_stream import adapt_messages

    async def fake_messages():
        yield _block("TextBlock", text="hi there")
        yield _message("AssistantMessage", content=[
            _block("ToolUseBlock", id="c1", name="apple_run_applescript",
                   input={"script": 'tell application "Mail" to get name of inbox\n'}),
            _block("ToolResultBlock", tool_use_id="c1", content="inbox", is_error=False),
            _block("TextBlock", text="\nall done"),
        ])
        yield _message("ResultMessage", subtype="success", duration_ms=100,
                       duration_api_ms=80, is_error=False, num_turns=1, session_id="s")

    types = []
    async for ev in adapt_messages(fake_messages()):
        types.append(ev.type)
    assert types == ["text_delta", "tool_use", "tool_result", "text_delta", "end"]


@pytest.mark.asyncio
async def test_rate_limit_message_emits_error_event() -> None:
    from assistant.brain.sdk_stream import adapt_messages

    async def fake_messages():
        yield _message("RateLimitEvent")

    async for ev in adapt_messages(fake_messages()):
        assert ev.type == "error"
        assert ev.error_code == "rate_limited"
        return

    pytest.fail("expected an event for RateLimitEvent")
