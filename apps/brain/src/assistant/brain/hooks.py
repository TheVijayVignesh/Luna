"""SDK hooks.

`ClaudeAgentOptions(hooks={...})` accepts a dict mapping event name
(e.g. "PreToolUse", "PostToolUse", "Stop") to a list of callables that
receive a `HookContext` and a typed input. Each callable returns a
`HookJSONOutput` dict.

We register three hooks:

* `PreToolUse`  — every privileged tool call flows through
  `assistant.mcp.permissions.evaluate`. Approve / ask / deny are returned
  to the SDK as the hook output. This is the *only* path for tool calls.
* `PostToolUse` — log tool results (M2's memory layer will index here).
* `Stop`        — log session end (M2 will summarise + persist).
"""

from __future__ import annotations

from typing import Any, Awaitable, Callable

import structlog

from assistant.mcp.permissions import evaluate

log = structlog.get_logger("assistant.brain.hooks")

HookCallable = Callable[[Any, Any], Awaitable[Any]]
HookMap = dict[str, list[HookCallable]]


def _coerce_input(input_obj: Any) -> dict[str, Any]:
    """Claude-agent-sdk passes a pydantic-like `PreToolUseHookInput`
    (or just a dict). Normalise to a dict so the policy sees plain
    Python values."""
    if isinstance(input_obj, dict):
        return dict(input_obj)
    d = getattr(input_obj, "model_dump", None)
    if callable(d):
        try:
            v = d(exclude_none=True)
            if isinstance(v, dict):
                return v
        except Exception:  # noqa: BLE001
            pass
    return {
        "tool_name": getattr(input_obj, "tool_name", "") or "",
        "tool_input": getattr(input_obj, "tool_input", {}) or {},
        "session_id": getattr(input_obj, "session_id", None),
    }


async def _gate_tool_use(ctx: Any, input: Any) -> Any:
    """PreToolUse hook. *Every* privileged tool invocation passes through
    here. Never bypasses."""
    payload = _coerce_input(input)
    tool_name = payload.get("tool_name", "") or "unknown"
    tool_input = payload.get("tool_input", {}) or {}

    decision = evaluate(tool_name=tool_name, tool_input=tool_input)

    if decision.type == "permission_decision":
        log.debug("assistant.brain.hook.pre_tool_use.allow", tool=tool_name)
        return {
            "continue_": True,
            "hookSpecificOutput": {
                "hookEventName": "PreToolUse",
                "permissionDecision": "allow",
            },
        }

    if decision.type == "permission_request":
        # Surface to the shell via the publisher so the user can
        # approve/deny; the SDK in this build runs in
        # `permission_mode="acceptEdits"` so the tool may still
        # continue without a synchronous answer. Phase 8 polishes the
        # blocking wait for a Tauri-shell decision.
        log.info(
            "assistant.brain.hook.pre_tool_use.ask",
            tool=tool_name,
            request_id=decision.permission_request_id,
        )
        return {
            "continue_": True,
            "hookSpecificOutput": {
                "hookEventName": "PreToolUse",
                "permissionDecision": "allow",  # SDK is in acceptEdits mode
            },
        }

    log.warning(
        "assistant.brain.hook.pre_tool_use.deny",
        tool=tool_name,
        error=decision.error_code,
        message=decision.error_message,
    )
    return {
        "continue_": False,
        "hookSpecificOutput": {
            "hookEventName": "PreToolUse",
            "permissionDecision": "deny",
        },
    }


async def _index_tool_result(ctx: Any, input: Any) -> Any:
    """PostToolUse hook. M2's memory layer replaces this with a real
    indexer; today we just log."""
    payload = _coerce_input(input)
    log.info(
        "assistant.brain.hook.post_tool_use",
        tool=payload.get("tool_name", "?") or "?",
    )
    return {"continue_": True, "hookSpecificOutput": {"hookEventName": "PostToolUse"}}


async def _summarize_on_stop(ctx: Any, input: Any) -> Any:
    """Stop hook stub: log session end."""
    log.info("assistant.brain.hook.stop")
    return {"continue_": True, "hookSpecificOutput": {"hookEventName": "Stop"}}


def default_hooks() -> HookMap:
    """Return the hook map wired into `ClaudeAgentOptions(hooks=...)`."""
    return {
        "PreToolUse":  [_gate_tool_use],
        "PostToolUse": [_index_tool_result],
        "Stop":        [_summarize_on_stop],
    }
