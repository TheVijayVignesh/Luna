"""Assistant brain — single asyncio process that owns voice, memory, MCP, and the LLM session.

Public surface used by the Tauri shell and by tests:

* `assistant.config.load_settings()` — typed `Settings`.
* `assistant.paths.ASSISTANT_HOME` — `~/.assistant`.
* `assistant.ipc.server.run_server()` — Unix-socket server the shell speaks to.
* `assistant.brain.backend.get_backend()` — returns the configured `AgentBackend`.
* `assistant.brain.backend.AgentBackend` — Protocol every backend implements.

Nothing in this package imports `claude-agent-sdk` (or any Anthropic/Claude type)
directly. That dependency is encapsulated in `assistant.brain.claude_code_backend`.
"""

from __future__ import annotations

__version__ = "0.1.0"

__all__ = ["__version__"]
