"""Brain subsystem: the LLM-facing Protocol + the one v0.1 implementation.

Nothing in the rest of the package imports `claude-agent-sdk` or any
Anthropic/Claude type — only `assistant.brain.types`, `assistant.brain.backend`.
"""

from __future__ import annotations
