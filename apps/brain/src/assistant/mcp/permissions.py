"""Permission pipeline for privileged tool calls.

Phase 2's policy defaults:

* **AppleScript via `apple` MCP server** — `acceptEdits` for a small
  curated list of safe applications (Finder, Mail, Safari, Calendar,
  Reminders, Notes, Music, System Events). Anything else triggers an
  `ask` event to the shell, which the user resolves before the call
  runs.
* **Memory write tool** (added by Phase 2 M4 integration) —
  `acceptEdits` for tool names beginning with `memory_write_fact`;
  `ask` for everything else.
* **Anything else** — `ask` by default.

The policy is reachable only via the PreToolUse hook in
`assistant.brain.hooks`. The Claude SDK never lets a tool call run
without first calling the hook, so every privileged invocation flows
through this pipeline. The brain never bypasses permissions.

This file is the *policy*. Enforcement lives in the SDK's PreToolUse
path which the `assistant.brain.hooks` module wires.
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Iterable

import structlog

from assistant.brain.types import StreamEvent

log = structlog.get_logger("assistant.mcp.permissions")


# ---------------------------------------------------------------------------
# Configuration
# ---------------------------------------------------------------------------


@dataclass(frozen=True)
class AppleScriptAllow:
    application: str          # e.g. "Finder", "Mail"
    verbs: frozenset[str] = frozenset()   # empty == allow any verb


DEFAULT_APPLE_APPS: tuple[AppleScriptAllow, ...] = (
    AppleScriptAllow("Finder"),
    AppleScriptAllow("Mail"),
    AppleScriptAllow("Safari"),
    AppleScriptAllow("Calendar"),
    AppleScriptAllow("Reminders"),
    AppleScriptAllow("Notes"),
    AppleScriptAllow("Music"),
    AppleScriptAllow("System Events", frozenset({"keystroke", "key code"})),
)


# Tool names whose owner we trust by default.
DEFAULT_TRUSTED_TOOLS: frozenset[str] = frozenset({
    "memory_write_fact",
    "memory_search",
    "memory_get",
    "Read",
    "Glob",
    "Grep",
    "WebFetch",
})


# ---------------------------------------------------------------------------
# Outcome
# ---------------------------------------------------------------------------


Decision = StreamEvent   # re-use the IPC StreamEvent shape so the wire is uniform.


# Verbs we permit for the `mcp__apple__keystroke` tool against System Events.
SYSTEM_EVENTS_KEYSTROKE_VERBS: frozenset[str] = frozenset(
    {"keystroke", "key code", "key down", "key up"}
)

# Apps we permit for `mcp__apple__run_applescript` (plus any of the
# variants the macos-automator-mcp exposes, like `run_jxa`).
APPLE_APPS_RUN_ANY_SCRIPT: frozenset[str] = frozenset(
    a.application for a in DEFAULT_APPLE_APPS if not a.verbs
)


def _app_allows_unrestricted_script(target: str) -> bool:
    t = (target or "").strip()
    if not t:
        return False
    for app in APPLE_APPS_RUN_ANY_SCRIPT:
        if app.lower() == t.lower():
            return True
    return False


def _keystroke_input_allowed(verbs: list[str]) -> bool:
    if not verbs:
        return False
    return all(v.lower() in SYSTEM_EVENTS_KEYSTROKE_VERBS for v in verbs)


def evaluate(
    *,
    tool_name: str,
    tool_input: dict[str, object],
) -> Decision:
    """Return the permission decision for a proposed tool invocation.

    The decision is encoded as a `StreamEvent` so the rest of the
    pipeline — including the shell's permission UX — can treat it
    uniformly with other LLM events.
    """
    if tool_name in DEFAULT_TRUSTED_TOOLS:
        log.debug(
            "assistant.mcp.permissions.allow",
            tool=tool_name,
            reason="trusted_default",
        )
        return _allow_event(tool_name)

    target = str(tool_input.get("application", "") or "").strip()
    verbs_raw = tool_input.get("verbs") or []
    verbs_list: list[str] = []
    if isinstance(verbs_raw, list):
        verbs_list = [str(v) for v in verbs_raw if v is not None]
    elif isinstance(verbs_raw, str):
        verbs_list = [verbs_raw]

    # macOS-automator-mcp's tool names look like `mcp__apple__run_applescript`
    # or `mcp__apple__run_jxa`; we also tolerate the legacy `apple__` prefix.
    is_apple = tool_name.startswith("mcp__apple__") or tool_name.startswith("apple__")

    if is_apple:
        tool_suffix = tool_name.split("__", 2)[-1] if "__" in tool_name else tool_name

        if tool_suffix in {"keystroke"}:
            if (
                target.lower() == "system events"
                and _keystroke_input_allowed(verbs_list)
            ):
                log.debug(
                    "assistant.mcp.permissions.allow",
                    tool=tool_name, target=target, reason="system_events_keystroke",
                )
                return _allow_event(tool_name)
            log.info(
                "assistant.mcp.permissions.ask",
                tool=tool_name, target=target,
                reason="keystroke_requires_ask",
            )
            return _ask_event(tool_name, tool_input, reason="keystroke call requires confirmation")

        # Generic AppleScript / JXA tools.
        if _app_allows_unrestricted_script(target):
            log.debug(
                "assistant.mcp.permissions.allow",
                tool=tool_name, target=target, reason="apple_app_allow_list",
            )
            return _allow_event(tool_name)
        log.info(
            "assistant.mcp.permissions.ask",
            tool=tool_name, target=target, reason="apple_app_not_in_allow_list",
        )
        return _ask_event(tool_name, tool_input, reason="application not in allow list")

    log.info(
        "assistant.mcp.permissions.ask",
        tool=tool_name, reason="default",
    )
    return _ask_event(tool_name, tool_input, reason="default policy is ask")


def _allow_event(tool_name: str) -> Decision:
    # Same shape as the SDK's "permission_decision" envelope.
    from assistant.brain.types import StreamEvent
    return StreamEvent(
        type="permission_decision",
        permission_tool_name=tool_name,
    )


def _ask_event(tool_name: str, tool_input: dict[str, object], reason: str) -> Decision:
    from assistant.brain.types import StreamEvent
    import time
    import uuid
    return StreamEvent(
        type="permission_request",
        permission_request_id=uuid.uuid4().hex,
        permission_tool_name=tool_name,
        permission_tool_input=dict(tool_input),
    )
