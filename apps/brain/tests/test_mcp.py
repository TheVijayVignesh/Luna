"""MCP subsystem + permission policy tests."""

from __future__ import annotations

import pytest

from assistant.mcp import (
    DEFAULT_APPLE_APPS,
    Decision,
    evaluate,
)
from assistant.mcp.permissions import (
    DEFAULT_TRUSTED_TOOLS,
    _ask_event,
    _allow_event,
)
from assistant.mcp.registry import (
    McpRegistry,
    McpServer,
    default_registry,
)
from assistant.brain.types import StreamEvent


# -- registry --------------------------------------------------------------


def test_default_registry_includes_apple():
    reg = default_registry()
    assert "apple" in reg.names()
    apple = reg._servers["apple"]
    assert apple.command == "uvx"
    assert apple.install_url.endswith("macos-automator-mcp")


def test_mcp_server_to_sdk_config_shape():
    s = McpServer(
        name="apple", command="uvx", args=["macos-automator-mcp@latest"],
        env={"X": "Y"},
    )
    cfg = s.to_sdk_config()
    assert cfg == {
        "command": "uvx",
        "args": ["macos-automator-mcp@latest"],
        "env": {"X": "Y"},
    }


def test_mcp_registry_to_servers_dict_uses_sdk_shape():
    reg = McpRegistry(servers=[
        McpServer(name="alpha", command="node", args=["alpha.js"]),
        McpServer(name="beta",  command="python", args=["-m", "beta"]),
    ])
    out = reg.to_servers_dict()
    assert out == {
        "alpha": {"command": "node", "args": ["alpha.js"]},
        "beta":  {"command": "python", "args": ["-m", "beta"]},
    }


def test_mcp_registry_register_and_unregister():
    reg = McpRegistry()
    reg.register(McpServer(name="x", command="echo"))
    assert "x" in reg.names()
    reg.unregister("x")
    assert "x" not in reg.names()


# -- permission policy ---------------------------------------------------


@pytest.mark.parametrize("tool_name", sorted(DEFAULT_TRUSTED_TOOLS))
def test_trusted_tools_get_allow(tool_name: str) -> None:
    decision = evaluate(tool_name=tool_name, tool_input={})
    assert decision.type == "permission_decision"


def test_apple_allow_list_lets_finder_through() -> None:
    decision = evaluate(
        tool_name="mcp__apple__run_applescript",
        tool_input={"application": "Finder"},
    )
    assert decision.type == "permission_decision"


def test_apple_unknown_app_emits_permission_request() -> None:
    decision = evaluate(
        tool_name="mcp__apple__run_applescript",
        tool_input={"application": "TritonBank"},
    )
    assert decision.type == "permission_request"
    assert decision.permission_tool_name == "mcp__apple__run_applescript"


def test_unknown_tool_emits_permission_request() -> None:
    decision = evaluate(
        tool_name="totally_unexpected_tool",
        tool_input={"x": 1},
    )
    assert decision.type == "permission_request"


def test_system_events_keystroke_is_allowed() -> None:
    decision = evaluate(
        tool_name="mcp__apple__keystroke",
        tool_input={"application": "System Events", "verbs": ["keystroke"]},
    )
    assert decision.type == "permission_decision"


def test_default_apple_apps_set_is_small_but_reasonable():
    apps = {a.application for a in DEFAULT_APPLE_APPS}
    assert {"Finder", "Mail", "Safari", "Calendar", "Notes"}.issubset(apps)


def test_ask_event_has_request_id() -> None:
    ev = _ask_event("mcp__apple__run_applescript", {"x": 1}, "reason text")
    assert isinstance(ev, StreamEvent)
    assert ev.type == "permission_request"
    assert ev.permission_request_id
    assert ev.permission_tool_input == {"x": 1}


def test_allow_event_is_permission_decision() -> None:
    ev = _allow_event("Read")
    assert ev.type == "permission_decision"
    assert ev.permission_tool_name == "Read"
