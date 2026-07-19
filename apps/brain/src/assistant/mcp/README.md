# Brain MCP (`apps/brain/src/assistant/mcp`)

## Purpose

The Model Context Protocol surface: a registry of MCP servers the brain
hands to the agent, and the permission policy that gates every privileged
tool call. The policy is decoupled from the registry: the registry decides
which servers exist; the policy decides which tool calls from those
servers run.

It does NOT: spawn the servers itself (the agent backend does via the
SDK), or implement the tools (external binaries like `uvx
macos-automator-mcp`).

## Public interface

### `registry.py`

- `@dataclass McpServer` — `name`, `command`, `args`, `env`, `install_url`,
  `description`; `to_sdk_config() -> dict` produces the
  `mcp_servers={...}`-compatible entry.
- `class McpRegistry` — holds `servers: list[McpServer]`; `names()`.
- `default_registry() -> McpRegistry` — the production default: **only the
  `apple` server** (`uvx macos-automator-mcp@latest`). filesystem/git/
  github/playwright are NOT included by default (would require their
  packages in the install).

### `permissions.py`

- `@dataclass(frozen=True) AppleScriptAllow` — `application`, `verbs`
  (empty == allow any verb).
- `DEFAULT_APPLE_APPS` — Finder, Mail, Safari, Calendar, Reminders, Notes,
  Music (any verb) + System Events (keystroke/key-code verbs only).
- `DEFAULT_TRUSTED_TOOLS` — `memory_write_fact`, `memory_search`,
  `memory_get`, `Read`, `Glob`, `Grep`, `WebFetch`.
- `evaluate(*, tool_name: str, tool_input: dict) -> Decision` — returns a
  `StreamEvent`-shaped decision (allow/ask). Trusted tools → allow;
  Apple tools → allowed only for permitted apps/verbs, else ask; anything
  else → ask by default.
- `Decision = StreamEvent` — the wire shape is uniform with LLM events.

## File inventory

```
__init__.py    — re-exports permissions + registry symbols
registry.py    — McpServer + McpRegistry + default_registry()
permissions.py — policy: DEFAULT_APPLE_APPS, DEFAULT_TRUSTED_TOOLS, evaluate()
servers/       — (empty; reserved for bundled servers — not implemented)
```

## Data structures / types

- `McpServer` — see above.
- `AppleScriptAllow` — application + verb allowlist.
- `Decision` — alias for `StreamEvent` (type `permission_request` or
  `permission_decision`).

## Dependencies

- **Depends on**: `brain.types` (`StreamEvent`).
- **Depended on by**: `assistant.__main__` (builds `default_registry()`,
  wires `set_permission_hook(evaluate)`), `brain.pydantic_backend`
  (`register_mcp_registry`, `set_permission_hook`, `process_tool_call`),
  `brain.orchestrator` (calls `evaluate_permissions` as defense-in-depth).
- **External deps**: the MCP servers' binaries (`uvx` for apple;
  others when plugins provide them).

## Invariants & gotchas

- **The permission gate runs in the backend's tool path AND in the
  orchestrator** (defense in depth). Both must agree.
- **`default_registry()` ships only the `apple` server**, even though
  `McpConfig.enabled` lists more names. Do not assume listing a name in
  config makes the server exist — the registry is the source of truth.
- **Servers that fail to start are pruned at boot**, not aborting turns —
  the backend logs and skips.
- **The policy never lets an unprivileged tool call run**: Apple tool →
  allowed only for the curated apps/verbs, else an `ask` (permission
  request) the shell resolves; anything else → `ask` by default.
- **The policy is the ONLY gate; the brain never bypasses permissions.**
- **`evaluate` returns a `StreamEvent`**, not a custom type — keep it that
  way so the shell's permission UX treats it uniformly.

## Common tasks

1. **Add a default MCP server**: add a `McpServer(...)` to
   `default_registry()` (and ensure the install includes its package).
2. **Trust a new tool**: add it to `DEFAULT_TRUSTED_TOOLS` in
   `permissions.py`.
3. **Change Apple app policy**: edit `DEFAULT_APPLE_APPS` /
   `SYSTEM_EVENTS_KEYSTROKE_VERBS`.
4. **Add a permission check for a new tool family**: extend `evaluate`'s
   branches (keep the `Decision = StreamEvent` shape).

## Testing

```bash
cd apps/brain && uv run --quiet python -m pytest -q tests/test_mcp.py
```

Covers registry shape + permission decisions for trusted/Apple/unknown
tools. Not covered: spawning real MCP servers, end-to-end tool execution.

## Cross-references

[brain README](../../../README.md) · [System architecture](../../../../../ARCHITECTURE.md) ·
[brain core](../brain/README.md) · [config](../../config.py)
