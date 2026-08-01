"""Tests for the layered, data-driven persona prompt builder.

Covers: layer ordering, the [SPEAK] directive contract (shared with
`test_dialogue_layer_directive.py`), name/description configurability,
personality-scalar prose, and the memory-layer flags.
"""

from __future__ import annotations

from assistant.config import (
    MemoryConfig,
    PersonalityConfig,
    SpeechConfig,
)
from assistant.persona import Persona


def _persona(**overrides) -> Persona:
    return Persona(
        name=overrides.get("name", "Luna"),
        description=overrides.get(
            "description", "You are calm, warm, curious, reliable, patient, and helpful."
        ),
        personality=overrides.get("personality", PersonalityConfig()),
        speech=overrides.get("speech", SpeechConfig()),
        memory=overrides.get("memory", MemoryConfig()),
    )


def test_system_prompt_has_all_layers_in_order() -> None:
    prompt = _persona().system_prompt()
    # Identity layer.
    assert prompt.startswith("You are Luna.")
    # Personality layer.
    assert "Personality — this is your temperament" in prompt
    # Behaviour layer.
    assert "Behaviour — how you act as a long-term companion" in prompt
    # Speech style layer (including the [SPEAK] directive).
    assert "Speech style — everything you say is read aloud" in prompt
    # Memory layer.
    assert "Memory — you have a persistent memory" in prompt
    # Layers appear in order.
    assert prompt.index("Personality") < prompt.index("Behaviour") < prompt.index(
        "Speech style"
    ) < prompt.index("Memory —")


def test_system_prompt_keeps_dialogue_directive_contract() -> None:
    """The persona prompt must satisfy the dialogue-layer contract pinned
    by `test_dialogue_layer_directive.py`: [SPEAK] tags, brain positioning,
    tools, and no vendor name."""
    prompt = _persona().system_prompt().lower()
    assert "[speak]" in prompt
    assert "[/speak]" in prompt
    assert "brain" in prompt
    assert "tool" in prompt
    assert "claude" not in prompt


def test_name_and_description_are_configurable() -> None:
    prompt = _persona(
        name="Kira",
        description="You are sharp, playful, and a little mischievous.",
    ).system_prompt()
    assert prompt.startswith("You are Kira.")
    assert "sharp, playful, and a little mischievous." in prompt


def test_personality_scalars_change_prose() -> None:
    warm = _persona(personality=PersonalityConfig(warmth=0.9)).system_prompt()
    cool = _persona(personality=PersonalityConfig(warmth=0.1)).system_prompt()
    assert "genuinely warm and caring" in warm
    assert "friendly, even tone" in cool


def test_verbosity_scalar_changes_prose() -> None:
    brief = _persona(personality=PersonalityConfig(verbosity=0.1)).system_prompt()
    chatty = _persona(personality=PersonalityConfig(verbosity=0.9)).system_prompt()
    assert "Most replies are a sentence or two" in brief
    assert "happy to explain at length" in chatty


def test_memory_layer_reflects_flags() -> None:
    on = _persona(
        memory=MemoryConfig(
            remember_preferences=True,
            remember_projects=True,
            remember_recurring_workflows=True,
        )
    ).system_prompt()
    off = _persona(
        memory=MemoryConfig(
            remember_preferences=False,
            remember_projects=False,
            remember_recurring_workflows=False,
        )
    ).system_prompt()
    assert "preferences (tools, voice, tone, environment)" in on
    assert "ongoing projects and important project decisions" in on
    assert "recurring workflows and habits" in on
    assert "preferences (tools, voice, tone, environment)" not in off


def test_memory_layer_always_remembers_names_and_style() -> None:
    prompt = _persona(
        memory=MemoryConfig(
            remember_preferences=False,
            remember_projects=False,
            remember_recurring_workflows=False,
        )
    ).system_prompt()
    assert "the user's name" in prompt
    assert "preferred coding style" in prompt
