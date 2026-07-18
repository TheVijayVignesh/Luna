"""Length-prefixed JSON protocol over a Unix socket.

Every message is a 4-byte big-endian length followed by a UTF-8 JSON payload
describing a `Message`. Messages are validated via `assistant.brain.types`.
"""

from __future__ import annotations

import json
import struct
from typing import Any

from assistant.brain.types import Message

_LENGTH_STRUCT = struct.Struct(">I")
_MAX_FRAME = 8 * 1024 * 1024  # 8 MiB; payloads above this are rejected.


def encode_frame(message: Message) -> bytes:
    """Serialise a `Message` into the wire frame (`>I len + json`)."""
    payload = message.model_dump_json().encode("utf-8")
    if len(payload) > _MAX_FRAME:
        raise ValueError(f"frame too large: {len(payload)} bytes (max {_MAX_FRAME})")
    return _LENGTH_STRUCT.pack(len(payload)) + payload


def decode_frame(data: bytes) -> Message:
    """Decode an already-extracted payload bytes object into a `Message`."""
    obj: dict[str, Any] = json.loads(data.decode("utf-8"))
    return Message.model_validate(obj)


async def read_frame(reader) -> bytes:
    """Read a single frame from an `asyncio.StreamReader`-style object."""
    header = await reader.readexactly(_LENGTH_STRUCT.size)
    (length,) = _LENGTH_STRUCT.unpack(header)
    if length == 0 or length > _MAX_FRAME:
        raise ValueError(f"invalid frame length: {length}")
    return await reader.readexactly(length)


async def write_frame(writer, message: Message) -> None:
    """Serialise and write a single frame to an `asyncio.StreamWriter`-style object."""
    writer.write(encode_frame(message))
    await writer.drain()


__all__ = [
    "encode_frame",
    "decode_frame",
    "read_frame",
    "write_frame",
]
