# Brain IPC (`apps/brain/src/assistant/ipc`)

## Purpose

The brain's process-boundary: a length-prefixed JSON Unix-socket server
(one for the Tauri shell, one for the Swift audio bridge), an in-process
broadcast `Publisher` for fan-out, and the frame encode/decode helpers.
This is how the shell sends `UserTurnMsg`/`InterruptMsg` and how audio
events reach every subscriber.

It does NOT: run the reasoning pipeline (the orchestrator does), own the
wire schemas (they live in `brain/types.py`), or capture audio.

## Public interface

### `protocol.py`

- `encode_frame(message: Message) -> bytes` — `>I len + JSON`, max 8 MiB.
- `decode_frame(data: bytes) -> Message` — validate a payload.
- `async read_frame(reader) -> bytes` — read one frame from an
  `asyncio.StreamReader`.
- `async write_frame(writer, message: Message) -> None`.

### `server.py`

- `async run_server(socket_path: str | os.PathLike, *, subscribe: bool) -> None`
  — bind + serve forever. `subscribe=True` (shell): the peer registers as a
  publisher subscriber and receives broadcast events. `subscribe=False`
  (bridge): send-only, **no replies are written** (writing would fill the
  bridge's receive buffer and stall the audio path).
- `set_brain_orchestrator(orchestrator | None)` / `get_brain_orchestrator()`
  — register the active orchestrator for turn dispatch.
- `_dispatch(message) -> Message` — Hello→Hello, Ping→Pong,
  UserTurnMsg→(background `run_turn`, replies Pong), InterruptMsg→
  `orchestrator.interrupt()` + Pong, everything else →
  `voice.orchestrator.brain_handle_audio_message`.

### `publisher.py`

- `class Publisher` — per-subscriber bounded async queues (default 256).
  - `async subscribe() -> _Subscriber`
  - `async unsubscribe(subscriber_id)`, `async mark_dead(subscriber_id)`
  - `async publish(message: Message)` — drop-oldest on full queue
  - `stream(subscriber_id)` — async-iterate a subscriber's messages
  - `subscriber_count()`
- `get_publisher() -> Publisher` — process-wide singleton.

## File inventory

```
__init__.py   — package marker
protocol.py   — frame encode/decode/read/write
publisher.py  — broadcast fan-out bus
server.py     — Unix-socket servers + turn/interrupt dispatch
```

## Data structures / types

Uses `brain.types.Message` (discriminated union) exclusively. No
module-local types beyond the `_Subscriber` dataclass (id, max_queue,
queue, alive).

## Dependencies

- **Depends on**: `brain.types` (Message), `voice.orchestrator`
  (`brain_handle_audio_message`, `_pong`), `brain.orchestrator`
  (`BrainOrchestrator` via TYPE_CHECKING + runtime registration).
- **Depended on by**: `assistant.__main__` (runs the two servers),
  `voice/orchestrator.py` (publisher), the shell's Rust IPC client, the
  Swift bridge client.
- **External deps**: `pydantic`, `structlog`, `asyncio` (stdlib).

## Invariants & gotchas

- **The brain is the single server on BOTH sockets.** `__main__` calls
  `run_server` twice. The Swift bridge is a client that pushes frames and
  never reads replies; the shell is a subscriber on the main socket.
- **Never write a reply to a `subscribe=False` (audio) peer.** It would
  fill the socket receive buffer and stall the audio pipeline.
- **`publisher.stream()` must NOT hold `self._lock` while iterating** —
  `publish()` also takes the lock; holding it would deadlock. The pump
  task and any publish must never be lock-nested.
- **Per-subscriber bounded queues** prevent a slow consumer from blocking
  the audio path. On overflow the OLDEST message is dropped (correctness
  beats history).
- **Frames > 8 MiB are rejected** by `encode_frame` and `read_frame`.
- **`UserTurnMsg` runs the turn as a background task** and replies Pong
  immediately; response events stream via the publisher. The shell does
  NOT wait for the full turn on the request frame.
- **Dispatcher order matters**: check `Hello`/`Ping` before falling
  through to audio messages; `UserTurnMsg`/`InterruptMsg` are handled
  before `brain_handle_audio_message`.
- **Every accepted shell connection gets a fresh subscriber id**; the
  shell's 5 s `brain_hello` heartbeat appears in logs as connect/disconnect
  pairs (normal).

## Common tasks

1. **Add a new request/response message**: add the schema to
   `brain/types.py` + the `Message` union, then a branch in `_dispatch`.
   If it's an audio-bridge message, handle it in
   `voice/orchestrator.brain_handle_audio_message` instead.
2. **Add a broadcast event**: publish it via the `Publisher`; the shell
   receives it on the main socket. Also add the Rust `VoiceEvent`/TS union
   entry.
3. **Add a new socket/subscriber type**: extend `run_server`'s `subscribe`
   flag or add a third server; update `__main__._run`'s `asyncio.gather`.

## Testing

```bash
cd apps/brain && uv run --quiet python -m pytest -q tests/test_smoke.py \
  tests/test_user_turn_dispatch.py tests/test_interrupt_dispatch.py \
  tests/test_voice.py
```

Covers frame round-trip, user-turn dispatch, interrupt dispatch, voice
message fan-out. Not covered: multi-client stress, real network.

## Cross-references

[brain README](../../../README.md) · [System architecture](../../../../../ARCHITECTURE.md) ·
[brain core](../brain/README.md) · [voice](../voice/README.md)
