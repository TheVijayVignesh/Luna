# Plugins

A Plugin is a Python entry-point group that registers MCP servers, tools, and
Skills into the running brain. Plugins are **not** the same as Skills — Skills
are reusable workflows; Plugins are modular capability providers.

## Authoring a plugin

Create a Python package:

```
my_plugin/
├── pyproject.toml
└── src/my_plugin/__init__.py
```

`pyproject.toml` must declare the entry point:

```toml
[project]
name = "my-plugin"
version = "0.1.0"
dependencies = ["assistant-brain>=0.1.0"]

[project.entry-points."assistant.plugins.v1"]
my_plugin = "my_plugin:register"
```

`src/my_plugin/__init__.py` exposes a single `register` function:

```python
from assistant.mcp.registry import MCPRegistry
from assistant.skills.contract import Skill

def register(mcp: MCPRegistry) -> None:
    # 1. Add an MCP server (or two).
    mcp.add_server(name="my-plugin", command=["my-mcp-server-binary"], env={})

    # 2. Register a Skill, if you have one.
    # (See docs/skill-dev.md for full Skill authoring.)
```

## Drop-in plugin (no Python project)

If you don't want to maintain a `pyproject.toml`, drop a Python file at:

```
~/.assistant/plugins/my_plugin.py
```

…with a top-level `register(mcp: MCPRegistry) -> None:` function. It will be
loaded at startup alongside installed entry-points.

## What plugins can do

- Add MCP servers (start them, hand them the registry, configure lifecycle).
- Register Skills with typed input/output schemas.
- Subscribe to events from the brain (lifecycle, voice state, etc.) — opt-in.

## What plugins cannot do

Plugins never directly depend on `claude-agent-sdk` or any vendor SDK. They see
only the `AgentBackend` Protocol and the documented MCP / Skill surfaces.

## Discovery lifecycle

1. Brain boots; `mcp.registry.boot()` runs the curated defaults.
2. `plugins.loader.discover()` walks PEP 660 entry-points + `~/.assistant/plugins`.
3. Each discovered `register()` is called with the live `MCPRegistry`.
4. Failures are logged; the brain still starts.
