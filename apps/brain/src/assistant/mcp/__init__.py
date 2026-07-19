"""MCP subsystem package."""

from assistant.mcp.permissions import (
    DEFAULT_APPLE_APPS,
    DEFAULT_TRUSTED_TOOLS,
    AppleScriptAllow,
    Decision,
    evaluate,
)
from assistant.mcp.registry import (
    McpRegistry,
    McpServer,
    default_registry,
)

__all__ = [
    "DEFAULT_APPLE_APPS",
    "DEFAULT_TRUSTED_TOOLS",
    "AppleScriptAllow",
    "Decision",
    "McpRegistry",
    "McpServer",
    "default_registry",
    "evaluate",
]
