"""Adapter that converts `claude-agent-sdk` message types into our
internal `StreamEvent` Pydantic schema.

The brain's `AgentBackend` Protocol exposes a single `StreamEvent`
envelope regardless of vendor; the real `ClaudeCodeBackend` translates
the SDK's content blocks (`TextBlock`, `ThinkingBlock`, `ToolUseBlock`,
`ToolResultBlock`) plus `ResultMessage`, `AssistantMessageError`,
`StreamEvent` into our flat `StreamEvent` discriminated-union.

Design notes
------------
* Mapping is one-to-many: a single SDK message can produce multiple
  `StreamEvent`s (e.g. an `AssistantMessage` containing both text and
  tool_use yields text_delta + tool_use).
* `permission_request` events come back from `can_use_tool` callbacks; the
  mapping puts them in `StreamEvent(type="permission_request", …)`.
* `error` events fire whenever the SDK returns an error message; the
  adapter normalises them onto `StreamEvent(type="error", …)` with
  the SDK error code preserved.
* Errors during streaming are propagated verbatim. The agent loop in
  `agent.py` decides whether to retry or surface to the user.
"""

from __future__ import annotations

import time
from typing import AsyncIterator, Iterable

import structlog

from assistant.brain.types import StreamEvent

log = structlog.get_logger("assistant.brain.sdk_stream")


def _now_ms() -> int:
    return int(time.time() * 1000)


def _norm_str(s: object) -> str | None:
    if s is None:
        return None
    if isinstance(s, str):
        return s
    return str(s)


def _tool_input_dict(input_obj: object) -> dict[str, object]:
    """SDK `input` may already be a dict, a pydantic model, or a stringified JSON.

    Normalise to a plain dict so `StreamEvent.tool_input` matches the
    schema (which is `dict[str, object]`).
    """
    if input_obj is None:
        return {}
    if isinstance(input_obj, dict):
        return dict(input_obj)
    model_dump = getattr(input_obj, "model_dump", None)
    if callable(model_dump):
        try:
            d = model_dump(exclude_none=True)
            if isinstance(d, dict):
                return d
        except Exception:  # noqa: BLE001
            pass
    text = getattr(input_obj, "text", None)
    if isinstance(text, str):
        try:
            import json
            d = json.loads(text)
            if isinstance(d, dict):
                return d
        except Exception:  # noqa: BLE001
            pass
    return {"_raw": _norm_str(input_obj) or ""}


async def adapt_messages(
    messages: AsyncIterator[object],
) -> AsyncIterator[StreamEvent]:
    """Consume the SDK's `receive_messages()` async iterator and yield
    our `StreamEvent` stream.

    Stops cleanly when the SDK yields `ResultMessage` (end of turn)."""
    async for msg in messages:
        for ev in _adapt_one(msg):
            yield ev


def _adapt_one(msg: object) -> Iterable[StreamEvent]:
    """Yield zero or more StreamEvents from a single SDK message."""
    api_error = getattr(msg, "error", None)
    if api_error:
        log.warning("assistant.brain.sdk.error", error=str(api_error))
        yield StreamEvent(
            type="error",
            error_code=_norm_str(getattr(api_error, "type", None)) or "sdk_error",
            error_message=_norm_str(api_error) or "claude-agent-sdk error",
        )
        return

    msg_type = type(msg).__name__

    if msg_type == "TextBlock":
        text = getattr(msg, "text", "")
        if text:
            yield StreamEvent(type="text_delta", text=text)
        return

    if msg_type == "ThinkingBlock":
        text = getattr(msg, "text", "")
        if text:
            yield StreamEvent(type="thinking_delta", thinking=text)
        return

    if msg_type == "ToolUseBlock":
        yield StreamEvent(
            type="tool_use",
            tool_use_id=getattr(msg, "id", None),
            tool_name=getattr(msg, "name", None),
            tool_input=_tool_input_dict(getattr(msg, "input", None)),
        )
        return

    if msg_type == "ToolResultBlock":
        yield StreamEvent(
            type="tool_result",
            tool_use_id=getattr(msg, "tool_use_id", None),
            tool_result_text=_norm_str(getattr(msg, "content", None)),
            is_error=bool(getattr(msg, "is_error", False)) or False,
        )
        return

    if msg_type == "AssistantMessage":
        # Stream the message's content blocks.
        content = getattr(msg, "content", None)
        if isinstance(content, list):
            for block in content:
                yield from _adapt_one(block)
        elif content is not None:
            yield StreamEvent(type="text_delta", text=_norm_str(content) or "")
        return

    if msg_type == "ResultMessage":
        yield StreamEvent(type="end")
        return

    if msg_type == "SystemMessage":
        # Subtype=`hook_response` for permission answers, etc.
        yield from _adapt_system(msg)

    if msg_type in ("TaskStartedMessage", "TaskUpdatedMessage", "TaskNotificationMessage",
                     "TaskProgressMessage", "MirrorErrorMessage", "UserMessage",
                     "StreamEvent", "RateLimitEvent", "HookEventMessage",
                     "SessionMessage"):
        # Forward as-is for completeness; the agent loop ignores messages it
        # doesn't handle.
        if msg_type == "StreamEvent":
            sdk_event = getattr(msg, "event", None)
            yield StreamEvent(
                type="text_delta",
                text=_norm_str(sdk_event) or "",
            )
        elif msg_type == "RateLimitEvent":
            # Surface as a soft error. Real adapter would inspect.
            yield StreamEvent(type="error", error_code="rate_limited",
                             error_message="provider rate limited; please retry")
        # Other SDK messages are intentionally ignored at the StreamEvent level.
        return


def _adapt_system(msg: object) -> Iterable[StreamEvent]:
    """Best-effort handling for SDK `SystemMessage`.

    If the SDK wires permission requests through SystemMessage (with
    subtype=permission_request), forward them as a `permission_request`
    StreamEvent for the shell UX.
    """
    subtype = getattr(msg, "subtype", None)
    if subtype in {"permission_request", "can_use_tool"}:
        data = getattr(msg, "data", None) or {}
        yield StreamEvent(
            type="permission_request",
            permission_request_id=_norm_str(getattr(data, "id", None)),
            permission_tool_name=_norm_str(getattr(data, "tool_name", None)),
            permission_tool_input=_tool_input_dict(getattr(data, "tool_input", None)),
        )
    return
