# Phase 2 — Claude Backend Architecture Decision

This document explains the architectural choice for the real `ClaudeCodeBackend`
implementation, ahead of starting Phase 2 work.

## Question

> Will the real `ClaudeCodeBackend` use the official `claude-agent-sdk`
> directly as planned, or are you proposing to communicate with the Claude
> Code CLI manually (for example by parsing subprocess stdout or similar)?

## Recommended answer — use the official `claude-agent-sdk`

Phase 2's `ClaudeCodeBackend` will use Anthropic's official
`claude-agent-sdk` Python package. This was the original plan and remains
the right answer.

### Why the official SDK

1. **It is the supported abstraction.** The Anthropic team owns this
   package. They publish it, version it, fix stream-stall bugs in it, and
   document its supported inputs and outputs. A hand-rolled CLI parser
   inherits all of those maintenance costs.
2. **It covers exactly the surface we need.** Per the Phase 0/1 research:
   - Persistent subprocess via `claude-agent-sdk`'s `ClaudeSDKClient`.
   - Built-in tools: Read/Write/Edit/Bash/Grep + MCP registry + hooks +
     sub-agents + slash commands + `CLAUDE.md` context + session
     resume.
   - Streaming tool-use events we can adapt to `StreamEvent`.
   - Heartbeat / stream-stall watchdog already discussed in the plan.
3. **It encapsulates the tool-use schema.** A hand-rolled CLI parser would
   have to re-derive the JSON shape of `tool_use` / `tool_result` blocks
   from stream-json output, and stay in lock-step with every CLI
   release. The SDK takes that burden.
4. **Phase 0 already imports it lazily.** `apps/brain/src/assistant/brain/claude_code_backend.py`
   uses `import` inside `start()` to defer the dependency to runtime,
   which is exactly the lazy-import pattern the SDK supports.
5. **The MVP cost is smaller.** We get session lifecycle, hooks, and
   permission policy out-of-the-box rather than rebuilding them. We
   can compose them with the brain's existing
   `AgentBackend` Protocol — the implementation is just a real
   `ClaudeSDKClient` behind the same interface we've already stubbed.

### What the Phase 0 stub proves

`apps/brain/src/assistant/brain/claude_code_backend.py` already
demonstrates that:

- The `AgentBackend` Protocol is the only abstraction the rest of the
  brain imports (`brain_handle_audio_message`, voice orchestrator,
  tests).
- The Phase 0 `ClaudeCodeBackend.start()` looks for the `claude` binary via
  `shutil.which("claude")` — keeping the dependency optional at boot.
- Subprocess launch uses `subprocess.Popen` with the SDK's documented
  CLI invocation: `--print --output-format stream-json --verbose`.
- Heartbeat via 15 s `asyncio` watchdog is already wired in
  `_run_watchdog`.

The gap is that Phase 0 used `subprocess.Popen` + line-buffered reads
directly. Phase 2 swaps that block for `claude-agent-sdk`'s
`ClaudeSDKClient`, keeping everything else (`start`, `send`,
`interrupt`, `heartbeat`, `stop`, the watchdog, the heartbeat-driven
restart budget described in the original plan).

### When we would have deviated (and why we won't)

We would hand-roll a CLI parser **only** if `claude-agent-sdk` had a
hard blocker against this product. Two candidate blockers and why
neither applies:

| Hypothetical blocker | Why it doesn't apply here |
|---|---|
| SDK is missing a feature we need (e.g. tool-call arguments stream-merge into a single event). | The Phase 0 plan's `StreamEvent` Pydantic schema is already abstract enough to absorb SDK gaps by mapping SDK events into our schema in the `claude_code_backend.py` adapter. We never lose events; we may just coalesce them. |
| SDK requires Node / a separate runtime. | `claude-agent-sdk` is pure Python (`pip install claude-agent-sdk`); no Node, no extra runtime. |

### Concrete shape of Phase 2's `ClaudeCodeBackend`

```python
# apps/brain/src/assistant/brain/claude_code_backend.py
from claude_agent_sdk import ClaudeAgentOptions, ClaudeSDKClient, query

class ClaudeCodeBackend:
    name = "ClaudeCodeBackend"

    def __init__(self) -> None:
        self._client: ClaudeSDKClient | None = None
        self._last_event_ts: float = 0.0

    async def start(self, system_prompt: str, session_id: str | None = None) -> None:
        opts = ClaudeAgentOptions(
            model=None,                          # pick user's configured model
            cli_path=shutil.which("claude"),
            permission_mode="acceptEdits",
            mcp_servers_path=str(Path("config/mcp.json")),
            hooks={
                "PreToolUse":  [validate_tool_schema, log_tool_call],
                "PostToolUse": [update_memory, log_tool_result],
                "Stop":        [write_turn_summary],
                "SessionStart":[load_relevant_context],
            },
            can_use_tool=_can_use_tool,
            max_buffer_size=8 * 1024 * 1024,
        )
        self._client = ClaudeSDKClient(options=opts)
        # ... handshake ...

    async def send(self, turn) -> AsyncIterator[StreamEvent]:
        async for event in self._client.send(turn.text):
            yield self._adapt(event)   # SDK event → our StreamEvent

    async def interrupt(self) -> None:  ...
    async def heartbeat(self) -> None: ...   # 15 s watchdog; restarts at 30 s silence
    async def stop(self) -> None:   ...
```

The `MCP registry` (Phase 6 of the plan) plugs in via the
`mcp_servers_path` argument — exactly the planned hook. The
`apple-automator-mcp` server, the GitHub/playwright/std servers the
user has configured, and the plugin-discovered servers all sit behind
that registry without any brain code change.

### Risks we accept (and how to mitigate)

| Risk | Mitigation |
|---|---|
| `claude-agent-sdk` ships a breaking change. | Pin a specific version range in `pyproject.toml`; the smoke test exercises `ClaudeCodeBackend` against the pinned release; upgrade via deliberate PR. |
| Long-context stream stalls on the SDK. | Keep the 15 s heartbeat / 30 s restart watchdog described in the original plan (already wired in Phase 0). The restart budget is 3 per session — we promote to user-visible error after that. |
| SDK's stream-json doesn't carry some event we want. | Map missing events to a synthetic `StreamEvent(type="text", text="…")` placeholder + log a warning; the user's transcript still has full coverage. |

## Decision

**Phase 2 uses `claude-agent-sdk` directly.**

The same `claude-agent-sdk`-over-Claude-Code-CLI boundary the plan
specified, with the SDK's `ClaudeSDKClient` taking the place of the
Phase 0 stub's hand-rolled `subprocess.Popen` + JSON parser. Nothing
else in the architecture changes.
