"""Pydantic schemas used across the brain boundary.

`Message` is the discriminated-union envelope that crosses IPC. `AgentBackend`
streams `StreamEvent` and accepts `UserTurn` + `PermissionRequest`.
Nothing in this module imports Claude/Anthropic types.

Phase 1 adds audio + voice-orchestrator message types: `VadState`, `WakeWord`,
`SttPartial`, `SttFinal`, `TtsStart`, `TtsEnd`, `TtsAudio`. They cross both
the audio socket (brain ↔ Swift bridge) and the shell socket (Tauri ↔ brain).
"""

from __future__ import annotations

from datetime import UTC, datetime
from typing import Annotated, Any, Literal, Union

from pydantic import BaseModel, ConfigDict, Field, RootModel

# ---- IPC envelope (any socket) --------------------------------------------


class BaseMessage(BaseModel):
    """Common envelope for every IPC frame."""

    model_config = ConfigDict(extra="forbid")

    id: str
    type: str
    ts_ms: int = Field(default_factory=lambda: int(datetime.now(UTC).timestamp() * 1000))


class Hello(BaseMessage):
    """Handshake; the shell sends `Hello{world:...}` to verify the wire."""

    type: Literal["hello"] = "hello"
    world: str = "world"


class Ping(BaseMessage):
    type: Literal["ping"] = "ping"


class Pong(BaseMessage):
    type: Literal["pong"] = "pong"


class Error(BaseMessage):
    type: Literal["error"] = "error"
    code: str
    message: str


# ---- Voice / audio events (Phase 1) ---------------------------------------


class VadState(BaseMessage):
    """Voice-activity-detector state transitions.

    Silero VAD streams `speech_prob` per 32 ms frame. The bridge emits
    `speech_start` when the running mean crosses `vad_threshold` with
    250 ms hysteresis and `speech_end` when it falls below for 600 ms.
    """

    type: Literal["vad_state"] = "vad_state"
    state: Literal["silence", "speech_start", "speech", "speech_end"]
    speech_prob: float = Field(ge=0.0, le=1.0)
    frame_index: int = 0


class WakeWord(BaseMessage):
    """Fired when the wake-word detector matches."""

    type: Literal["wake_word"] = "wake_word"
    word: str
    confidence: float = Field(ge=0.0, le=1.0)
    model_id: str  # e.g. "hey_assistant_v0"


class SttPartial(BaseMessage):
    """Incremental partial transcript from WhisperKit streaming decode."""

    type: Literal["stt_partial"] = "stt_partial"
    text: str
    language: str | None = None
    utterance_id: str  # grouping key; same value across partial → final


class SttFinal(BaseMessage):
    """Final transcript for an utterance, emitted after SPEECH_END + 600 ms."""

    type: Literal["stt_final"] = "stt_final"
    text: str
    language: str | None = None
    utterance_id: str
    audio_path: str | None = None  # saved PCM for replay-after-interrupt


class SttStop(BaseMessage):
    """Stop the STT engine (e.g. when the user disables listening)."""

    type: Literal["stt_stop"] = "stt_stop"


# ---- Phase 5.4: shell → brain turns --------------------------------------


class UserTurnMsg(BaseMessage):
    """A user turn the shell wants the brain to respond to.

    Phase 5.4: the shell's `BrainClaudeCode` adapter publishes this on
    `assistant://user_turn` (a Tauri-side IPC channel). The Tauri
    shell's Rust process relays it to the brain over the same Unix
    socket that carries the audio events. The brain's IPC server
    dispatches it to the `BrainOrchestrator.run_turn()` method.

    The `user_turn` field carries the same payload the orchestrator
    expects: a user text, optional session id, optional image
    attachments, optional audio path. The shell fills the text
    from the final STT transcript (or, in non-voice modes, from
    a direct text input). Personality hints are encoded into
    the system prompt prefix by the orchestrator; they are not
    carried in the wire payload (yet).
    """

    type: Literal["user_turn"] = "user_turn"
    text: str
    session_id: str | None = None
    images: list[str] = Field(default_factory=list)
    audio_path: str | None = None
    # Optional: per-turn generation id, used by the shell to
    # drop stale turns. The brain echoes it on every event
    # so the shell can route only events for the current
    # generation.
    generation: int | None = None


class InterruptMsg(BaseMessage):
    """Cancel the in-flight turn (barge-in).

    Phase 5.5: the shell's `BrainClaudeCode` publishes this when the
    user interrupts (VAD speech during Speaking, wake-word reset, or a
    manual key). The Tauri shell relays it to the brain; the IPC server
    dispatches it to `BrainOrchestrator.interrupt()`, which cancels the
    in-flight reasoning stream AND the streaming TTS worker so no audio
    plays after the interrupt.
    """

    type: Literal["interrupt"] = "interrupt"
    generation: int | None = None


# ---- Status / connection events (Phase 1) -------------------------------


class BrainStatus(BaseMessage):
    """Brain lifecycle status. The renderer subscribes for ready / boot
    transitions."""

    type: Literal["brain_status"] = "brain_status"
    state: Literal["unknown", "booting", "ready", "disconnected", "error"]
    detail: str | None = None


class AudioFrame(BaseMessage):
    """Forwarded 16 kHz mono Float32 audio PCM from the bridge.

    The bridge retains responsibility for mic capture, AEC/AGC/NS,
    resampling, and framing per ADR-018 — it sends these raw PCM frames
    to the brain where downstream consumers (wake-word detector today,
    eventually additional on-device audio classifiers) operate. Frames
    are ~20 ms each (320 samples at 16 kHz); the wake-word detector
    accumulates and runs inference per its own window size.

    Defining this on the IPC envelope keeps the brain entirely
    independent of the bridge's specific audio engine state and lets
    the wake-word detector live in any layer without changing the wire.
    """

    type: Literal["audio_frame"] = "audio_frame"
    samples_b64: str              # base64 little-endian Float32 mono PCM
    sample_rate_hz: int = 16_000
    frame_index: int = 0          # monotonically increasing per bridge
    stream_id: str = "main"       # future-proof for multi-stream audio


# ---- TTS events (forward-compat; Phase 3 emits these) ---------------------


class TtsStart(BaseMessage):
    type: Literal["tts_start"] = "tts_start"
    voice: str
    sample_rate_hz: int
    generation_id: int


class TtsEnd(BaseMessage):
    type: Literal["tts_end"] = "tts_end"
    generation_id: int
    cancelled: bool = False


class TtsAudio(BaseMessage):
    """Audio frames produced by the TTS engine.

    Phase 1 does not emit this (no TTS yet); Phase 3 wires it. The fields are
    fixed here so the rest of the orchestrator can be written today.

    Phase 5.5: `visemes` carries one ARKit viseme index per ~20 ms of
    audio within this chunk (computed by the TTS service from Kokoro's
    phoneme stream). The renderer advances through them in sync with
    playback to drive the avatar's mouth (real phoneme-driven lip sync,
    not amplitude faking).
    """

    type: Literal["tts_audio"] = "tts_audio"
    generation_id: int
    sample_rate_hz: int
    samples_b64: str  # base64 of little-endian float32 mono PCM
    # 'flush' marks end-of-stream for a single sentence; the bridge awaits
    # the next TtsStart before resuming playback.
    flush: bool = False
    # ARKit viseme index per ~20 ms frame of `samples_b64`. Empty when the
    # TTS backend doesn't expose phonemes (stub fallback).
    visemes: list[int] = Field(default_factory=list)


# ---- Errors are first-class; everything else goes here. -------------------


# Anything not yet modelled explicitly falls under Unknown; the brain rejects
# unknown types with a typed Error reply.
class Unknown(BaseMessage):
    type: Literal["unknown"] = "unknown"
    raw_type: str = ""
    payload: dict[str, Any] = Field(default_factory=dict)


class Message(RootModel):
    """Discriminated-union wire envelope. Construct as `Message(root=Hello(...))`."""

    root: Annotated[  # type: ignore[type-arg]
        Union[  # type: ignore[valid-type]
            Hello,
            Ping,
            Pong,
            Error,
            VadState,
            WakeWord,
            SttPartial,
            SttFinal,
            SttStop,
            AudioFrame,
            TtsStart,
            TtsEnd,
            TtsAudio,
            UserTurnMsg,
            InterruptMsg,
            BrainStatus,
        ],
        Field(discriminator="type"),
    ]


# ---- AgentBackend envelope -------------------------------------------------


class UserTurn(BaseModel):
    """A turn the agent should respond to.

    May be user text, a tool result, or an injected system note (for
    re-anchoring after interrupt or for voice replays).
    """

    model_config = ConfigDict(extra="forbid")

    text: str
    session_id: str | None = None
    images: list[str] = Field(default_factory=list)  # paths or URLs
    audio_path: str | None = None  # for voice replays after interrupt


class StreamEvent(BaseModel):
    """A single event produced by the LLM stream.

    Kept model-agnostic on purpose. The `ClaudeCodeBackend` synthesises these
    from `claude-agent-sdk`'s raw event stream; any future backend would do the
    same without the rest of the app having to change.
    """

    model_config = ConfigDict(extra="forbid")

    type: Literal[
        "text_delta",
        "thinking_delta",
        "tool_use",
        "tool_result",
        "permission_request",
        "permission_decision",
        "interrupt",
        "error",
        "end",
    ]
    text: str | None = None
    thinking: str | None = None
    tool_use_id: str | None = None
    tool_name: str | None = None
    tool_input: dict[str, Any] | None = None
    tool_result_text: str | None = None
    is_error: bool = False
    permission_request_id: str | None = None
    permission_tool_name: str | None = None
    permission_tool_input: dict[str, Any] | None = None
    error_code: str | None = None
    error_message: str | None = None


class PermissionRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    id: str
    tool_name: str
    tool_input: dict[str, Any]
    reason: str


# ---- Memory schemas -----------------------------------------------------


class EpisodicTurn(BaseModel):
    """One row of conversation history; recent-N turns per session."""

    model_config = ConfigDict(extra="forbid")

    id: str
    session_id: str
    turn_index: int
    role: Literal["user", "assistant", "system", "tool"]
    content: str
    tool_calls: list[dict[str, Any]] = Field(default_factory=list)
    tool_results: list[dict[str, Any]] = Field(default_factory=list)
    importance: float = 1.0
    embedding_id: str | None = None
    timestamp: datetime


class SemanticChunk(BaseModel):
    """One chunk in the vector + metadata index (LanceDB)."""

    model_config = ConfigDict(extra="forbid")

    id: str = ""
    text: str
    embedding: list[float] = Field(default_factory=list)
    source: Literal["conversation", "summary", "note", "doc"]
    ts: datetime
    session_id: str | None = None
    tags: list[str] = Field(default_factory=list)


class KnowledgeFact(BaseModel):
    """Durable key → fact with confidence decay."""

    model_config = ConfigDict(extra="forbid")

    id: str = ""
    category: Literal[
        "user", "hardware", "software",
        "preferences", "project", "coding_style", "misc",
    ] = "misc"
    key: str
    value: str
    embedding: list[float] = Field(default_factory=list)
    source: Literal["wizard", "plugin", "agent", "user"] = "agent"
    confidence: float = 1.0
    first_seen: datetime
    last_seen: datetime
    tags: list[str] = Field(default_factory=list)


class SessionSummary(BaseModel):
    """Generated at session end by the Stop hook and indexed."""

    model_config = ConfigDict(extra="forbid")

    session_id: str
    started_at: datetime
    ended_at: datetime
    summary: str
    key_facts: list[str]
    embedding: list[float] = Field(default_factory=list)


class WorkingMemoryEntry(BaseModel):
    """One entry in the session-scoped working memory.

    Working memory is temporary: it exists only while a conversation
    session is active and is cleared when the session expires. Entries
    are keyed by a short string (e.g. "goal", "topic", "last_question")
    so the orchestrator can both read and write structured context.
    """

    model_config = ConfigDict(extra="forbid")

    key: str
    value: str
    session_id: str
    updated_at: datetime
