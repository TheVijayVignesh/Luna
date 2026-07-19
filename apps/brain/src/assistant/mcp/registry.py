"""MCP server registry.

Wraps the `claude-agent-sdk` MCP server surface (stdin/stdout JSON-RPC).
The plan is to ship a curated default set — filesystem, git, GitHub,
AppleScript, memory — and let the user extend via plugins.

Today's scope (M3 of Phase 2):

* `McpServer` value type — name, command, args, env, install URL.
* `McpRegistry` — owns the list of MCP servers the brain hands to
  `ClaudeAgentOptions(mcp_servers=...)`.
* `defaults()` — returns the curated Phase 2 set:

    - `apple`  → `steipete/macos-automator-mcp` (AppleScript + JXA).
    - `filesystem`, `git`, `github` are deferred to Phase 6 (MCP breadth);
      not in v0.1 by default. The AppleScript bridge is enough for
      Phase 2's "control the Mac" demonstration.

Permission gating is NOT in this module — see
`assistant.mcp.permissions.PermissionPolicy`. The two are decoupled: the
registry decides which servers exist; the policy decides which tool calls
from those servers run.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any

import structlog

log = structlog.get_logger("assistant.mcp.registry")


@dataclass
class McpServer:
    """One MCP server the brain wants `claude-agent-sdk` to boot."""

    name: str
    command: str                          # e.g. "uvx", "node", "npx"
    args: list[str] = field(default_factory=list)
    env: dict[str, str] = field(default_factory=dict)
    install_url: str | None = None
    description: str = ""

    def to_sdk_config(self) -> dict[str, Any]:
        """Return the SDK `mcp_servers={...}`-compatible entry."""
        cfg: dict[str, Any] = {
            "command": self.command,
            "args": list(self.args),
        }
        if self.env:
            cfg["env"] = dict(self.env)
        return cfg


class McpRegistry:
    """Owns the set of MCP servers the brain boots per session.

    The set is small by design: every entry is a trusted, mature,
    widely-used server. Extensibility arrives in Phase 6 via plugins.
    """

    def __init__(self, servers: list[McpServer] | None = None) -> None:
        self._servers: dict[str, McpServer] = {}
        for server in servers or []:
            self._servers[server.name] = server

    def register(self, server: McpServer) -> None:
        self._servers[server.name] = server
        log.info("assistant.mcp.registry.register", name=server.name)

    def unregister(self, name: str) -> None:
        self._servers.pop(name, None)

    def to_servers_dict(self) -> dict[str, Any]:
        """Format the SDK expects:
        ``{"<name>": {"command": "...", "args": [...], "env": {...}}}``.
        """
        return {name: s.to_sdk_config() for name, s in self._servers.items()}

    def names(self) -> list[str]:
        return sorted(self._servers)


def default_registry() -> McpRegistry:
    """The Phase 2 default — AppleScript + memory only.

    filesystem/git/github/playwright land in Phase 6 of the roadmap.
    Listing them here would require their respective npm/pip packages
    in the install; today those are only available via plugins.
    """
    return McpRegistry(
        servers=[
            McpServer(
                name="apple",
                command="uvx",
                args=["macos-automator-mcp@latest"],
                env={},
                install_url="github.com/steipete/macos-automator-mcp",
                description=(
                    "Runs AppleScript and JavaScript for Automation (JXA) "
                    "on macOS — Finder, Mail, Safari, Calendar, …"
                ),
            ),
        ]
    )
