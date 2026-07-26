"""
test_dialogue_layer_directive.py — Phase 5.3/5.5 regression test.

The orchestrator's `system_prompt_prefix` is the contract
between the brain runtime and the dialogue layer. It instructs
the reasoning engine to wrap every user-facing utterance in
[SPEAK]…[/SPEAK] tags so the dialogue layer can extract
the spoken text. If the directive is missing, the
dialogue layer sees raw engineering output and the user
hears implementation details — the exact behaviour this
contract is designed to prevent.

This test pins the directive's presence and the
in-character language. A future refactor that drops
or weakens the directive will fail this test and force
a deliberate change.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any

import pytest


@dataclass
class _CapturedPrompt:
    """Captures the system prompt passed to the backend."""

    system_prompt: str = ""


@dataclass
class _FakePublisher:
    events: list[Any] = field(default_factory=list)

    def publish(self, event: Any) -> None:
        self.events.append(event)


def test_system_prompt_prefix_includes_speak_directive() -> None:
    """The orchestrator's default system_prompt_prefix
    must instruct Claude Code to use [SPEAK]…[/SPEAK]
    tags for any user-facing speech.
    """
    from assistant.brain.orchestrator import BrainOrchestrator

    # We instantiate the orchestrator with a no-op
    # backend. The orchestrator should call
    # backend.start(system_prompt=...) with a prompt
    # that contains the [SPEAK] directive.
    captured = _CapturedPrompt()

    class _CapturingBackend:
        name = "CapturingBackend"

        async def start(
            self, *, system_prompt: str, session_id: str | None = None
        ) -> None:
            captured.system_prompt = system_prompt

        async def send(self, *args: Any, **kwargs: Any) -> Any:  # pragma: no cover
            return None

        async def stop(self) -> None:  # pragma: no cover
            return None

    orch = BrainOrchestrator(
        backend=_CapturingBackend(),  # type: ignore[arg-type]
        memory_stores=None,  # type: ignore[arg-type]
        publisher=_FakePublisher(),  # type: ignore[arg-type]
        mcp_registry=None,
        tts_service=None,
    )

    # Drive one turn so the orchestrator composes the
    # system prompt and passes it to the backend.
    import asyncio

    async def _drive() -> None:
        # Phase 5.4: the system prompt is fixed at start()
        # (per-turn memory is added inside run_turn as a
        # turn-text prefix). The fixed system prompt is
        # what the dialogue-layer directive is part of.
        prompt = orch._initial_system_prompt()  # type: ignore[attr-defined]
        captured.system_prompt = prompt

    asyncio.run(_drive())

    assert captured.system_prompt, "orchestrator produced no system prompt"
    # The directive must be present in some form. We
    # don't pin the exact wording (Claude Code may
    # prefer a slightly different phrasing), but the
    # [SPEAK]…[/SPEAK] convention must be in there.
    assert "[SPEAK]" in captured.system_prompt, (
        "system prompt is missing the [SPEAK] opening tag "
        "directive. The dialogue layer cannot extract "
        "spoken text without it. See Phase 5.3 docs."
    )
    assert "[/SPEAK]" in captured.system_prompt, (
        "system prompt is missing the [/SPEAK] closing tag "
        "directive. The dialogue layer cannot extract "
        "spoken text without it."
    )


def test_system_prompt_positions_brain_runtime() -> None:
    """The system prompt should position the assistant as the brain's
    reasoning runtime, not as a text generator. This is the Phase 5.5
    architectural contract (provider-independent; no vendor is named).
    """
    from assistant.brain.orchestrator import BrainOrchestrator

    captured = _CapturedPrompt()

    class _CapturingBackend:
        name = "CapturingBackend"

        async def start(
            self, *, system_prompt: str, session_id: str | None = None
        ) -> None:
            captured.system_prompt = system_prompt

        async def send(self, *args: Any, **kwargs: Any) -> Any:  # pragma: no cover
            return None

        async def stop(self) -> None:  # pragma: no cover
            return None

    orch = BrainOrchestrator(
        backend=_CapturingBackend(),  # type: ignore[arg-type]
        memory_stores=None,  # type: ignore[arg-type]
        publisher=_FakePublisher(),  # type: ignore[arg-type]
        mcp_registry=None,
        tts_service=None,
    )

    import asyncio

    async def _drive() -> None:
        prompt = orch._initial_system_prompt()  # type: ignore[attr-defined]
        captured.system_prompt = prompt

    asyncio.run(_drive())

    # The prompt must identify the assistant as the brain / reasoning
    # runtime (not a chat model) and must mention tools. It must NOT
    # name any single vendor (provider-independent contract).
    prompt_lower = captured.system_prompt.lower()
    assert "brain" in prompt_lower or "reasoning" in prompt_lower, (
        "system prompt does not identify the assistant as the brain / "
        "reasoning runtime. The companion's brain must be explicit."
    )
    assert "tool" in prompt_lower, (
        "system prompt does not mention tools. Tool use is the brain's "
        "primary capability; the prompt must remind the model."
    )
    assert "claude" not in prompt_lower, (
        "system prompt must not name a specific vendor — the brain "
        "runtime is provider-independent (Phase 5.5)."
    )
