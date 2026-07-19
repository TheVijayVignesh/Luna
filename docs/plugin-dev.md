# Authoring Skills

Skills are reusable workflows the agent invokes by name. They are one layer
above MCP servers — Skills compose MCP tools, memory, voice, shell, and the
LLM into a single named capability.

This guide assumes you've read [`ARCHITECTURE.md`](ARCHITECTURE.md). The
canonical contract lives in `apps/brain/src/assistant/skills/contract.py`.

## What a Skill is

- A Python callable with typed input and output (Pydantic `BaseModel`).
- A Markdown description shown to the LLM so it knows when to invoke it.
- A `SkillContext` providing access to backend, MCP, memory, voice, and shell.
- Bound by the same permissions policy as any tool call (PreToolUse policy applies).

Skills are surfaced to the LLM as the single MCP tool:

```text
skill_run(name: str, args: dict) -> dict
```

The agent never invokes a skill directly; it asks the `skill_run` tool to do
so. That keeps the skills themselves inside the regular tool-call flow with
hooks (validation, audit, confirmation).

## Authoring a built-in Skill

Add a new file at `apps/brain/src/assistant/skills/builtin/<name>.py`:

```python
from pydantic import BaseModel, Field

from assistant.brain.types import StreamEvent
from assistant.skills.contract import SkillContext

class Input(BaseModel):
    topic: str = Field(description="Subject to brief on.")

class Output(BaseModel):
    summary: str
    speak_aloud: bool = False

name = "morning_routine"
description = (
    "Pulls calendar, weather, top inbox items, and last session summary, "
    "produces a brief briefing, optionally reads it aloud."
)

async def run(ctx: SkillContext, input: Input) -> Output:
    items: list[str] = []

    # Use the AgentBackend (no vendor SDK imports here).
    async for event in ctx.backend.send(
        type("UserTurn", (), {"text": f"brief me on {input.topic}"})()
    ):
        if event.type == "text_delta":
            items.append(event.text or "")

    text = "".join(items).strip()

    if ctx.voice is not None and text:
        await ctx.voice.speak(text)

    return Output(summary=text, speak_aloud=bool(text))
```

Then register it in `apps/brain/src/assistant/skills/builtin/__init__.py` and
include its name in `assistant.config.SkillsConfig.enabled`.

## Authoring a drop-in Skill (no Python project)

Place a file at `~/.assistant/skills/<name>.py` with a top-level:

```python
async def run(ctx: SkillContext, input: BaseModel) -> BaseModel: ...
```

plus `name` (str) and `description` (str) module-level constants.

The loader picks it up at brain startup. Failures log a warning and skip —
the brain continues booting.

## Discovering which Skills exist

The settings UI's "Skills" panel calls `skill_list()` (an MCP tool) to
enumerate what is actually registered at runtime.

## Constraints

- Skills MUST NOT directly import `claude-agent-sdk` or any vendor SDK.
- Skills MUST NOT block the asyncio loop (use `await ctx.backend.send(...)`,
  never `subprocess.run` synchronously).
- Skills MUST validate input via Pydantic.
- Skills MUST NOT touch the filesystem outside `ctx.voice`'s authorized roots.

## Testing Skills

Unit-test a Skill by constructing a `SkillContext` with stubbed backend,
memory, voice. The protocol surface is documented but minimal in Phase 0;
Phase 6 fleshes it out with a deterministic test fixture.
