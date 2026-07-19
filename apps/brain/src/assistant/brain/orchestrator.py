"""Brain orchestrator: user turn → Brain Runtime → response events.

Phase 2 M4 ships the production pipeline that ties Phase 1 (audio/IPC),
Phase 2 M1 (reasoning), Phase 2 M2 (memory), and Phase 2 M3 (MCP +
permissions) into a single per-turn driver.

Phase 5.4 (Claude Code runtime integration) refactored the lifecycle to
a persistent session that starts ONCE at app launch and lives for the
lifetime of the application.

Phase 5.5 (provider-independent Brain Runtime) replaces the reasoning
engine: Claude Code is no longer the implementation target. The backend
is now `PydanticAgentBackend` (PydanticAI + an OpenAI-compatible
provider — today MiniMax). The orchestrator's job, the wire protocol,
and the shell-facing events are unchanged; only the engine behind
`AgentBackend` moved. Additionally, Phase 5.5 makes the pipeline fully
streaming:

* text streams token-by-token through the dialogue layer as it arrives;
* **streaming TTS** — complete sentences are synthesised and published
  the moment they are ready, so the avatar begins speaking BEFORE the
  model finishes generating (one TtsStart/TtsEnd per turn);
* barge-in cancels the reasoning stream AND the streaming TTS worker.

Pipeline
--------
1. `start()` once at app launch — boot the reasoning runtime with the
   initial system prompt; capture the `session_id`; emit
   `claude_code_session_started` to the shell.
2. Per `run_turn`:
     a. Receive a `UserTurn`.
     b. Compose a turn-scoped memory context (episodic + semantic
        + knowledge) and fold it into the turn.
     c. Stream backend events:
        * `text_delta`         → run through the **dialogue layer**;
                                the spoken text is emitted as
                                `speak_delta` to the shell AND fed to
                                the streaming TTS runner (sentences
                                synthesise as they complete).
        * `thinking_delta`     → log only. NEVER reaches the user.
        * `tool_use`           → forwarded; permission policy run
                                (defense in depth).
        * `tool_result`        → forwarded; buffered for memory.
        * `permission_request` → forwarded.
        * `interrupt`          → cancel the TTS runner; break.
        * `end` / `error`      → break the loop; finalise.
     d. Persist user + assistant turns to episodic memory.
     e. Emit `turn_completed`.
3. `stop()` once at app shutdown — disconnect the runtime.

This file is the **single** composition root for backend + memory +
dialogue + streaming TTS. The shell sees every event in order via the
publisher fan-out.
"""

from __future__ import annotations

import time
import uuid as _uuid
from typing import TYPE_CHECKING

uuid = _uuid

import structlog

from assistant.brain.types import (
    BrainStatus,
    Hello,
    Message,
    StreamEvent,
    UserTurn,
)
from assistant.dialogue import DialogueLayer
from assistant.mcp.permissions import evaluate as evaluate_permissions
from assistant.memory.extraction import extract_memory_notes
from assistant.tts import StreamingTtsRunner, StubTtsService, TtsService

if TYPE_CHECKING:
    from assistant.brain.backend import AgentBackend
    from assistant.ipc.publisher import Publisher
    from assistant.memory import MemoryStores
    from assistant.persona import Persona

log = structlog.get_logger("assistant.brain.orchestrator")

_SENTENCE_TERMINATORS = ".!?\n"


def _now_ms() -> int:
    return int(time.time() * 1000)


def _safe(s: object) -> str:
    s = str(s)
    return s.replace("|", "/").replace("\n", " ")


def _segment_sentences(buf: str) -> tuple[list[str], str]:
    """Naive sentence segmentation shared with the shell-side manager.

    Returns (complete_sentences, remainder). A sentence completes at the
    last `.`, `!`, `?`, or newline. Good enough for streaming TTS; a
    smarter splitter can replace this without touching callers.
    """
    last_terminator = -1
    for i in range(len(buf) - 1, -1, -1):
        if buf[i] in _SENTENCE_TERMINATORS:
            last_terminator = i
            break
    if last_terminator == -1:
        return [], buf
    complete_part = buf[: last_terminator + 1]
    remainder = buf[last_terminator + 1 :]
    sentences: list[str] = []
    last = 0
    for i, c in enumerate(complete_part):
        if c in _SENTENCE_TERMINATORS:
            s = complete_part[last : i + 1].strip()
            if s:
                sentences.append(s)
            last = i + 1
    return sentences, remainder


# ---------------------------------------------------------------------------
# Orchestrator
# ---------------------------------------------------------------------------


class BrainOrchestrator:
    """Compose the brain components into a single per-turn pipeline.

    Phase 5.4 lifecycle: `start()` → many `run_turn()` → `stop()`. The
    reasoning runtime is brought up once and reuses the same session_id
    for every turn. The `start()`/`stop()` pair must be balanced.
    """

    def __init__(
        self,
        *,
        backend: AgentBackend,
        memory_stores: MemoryStores,
        publisher: Publisher,
        mcp_registry: object = None,           # type: ignore[type-arg]
        tts_service: TtsService | None = None,
        tts_voice: str = "af_heart",
        tts_speed: float = 1.0,
        # Memory tuning (Phase 6). Mirrors `MemoryConfig`.
        episodic_n: int = 10,
        semantic_top_k: int = 8,
        knowledge_top_k: int = 8,
        semantic_relevance: float = 0.35,
        memory_confidence: float = 0.6,
        session_timeout_s: float = 480.0,
        # Phase 7 polish: the layered, data-driven persona. When supplied,
        # it renders the system prompt (identity → personality → behaviour →
        # speech style → memory layers). `system_prompt_prefix` is the
        # fallback for callers that don't use the persona system.
        persona: Persona | None = None,
        # Legacy: a raw system-prompt prefix. If neither `persona` nor this
        # is supplied, a default persona is built from settings.
        system_prompt_prefix: str | None = None,
        enable_tts_request: bool = True,
    ) -> None:
        self.backend = backend
        self.memory = memory_stores
        self._episodic_n = episodic_n
        self._semantic_top_k = semantic_top_k
        self._knowledge_top_k = knowledge_top_k
        self._session_timeout_s = session_timeout_s
        self.publisher = publisher
        self.mcp_registry = mcp_registry
        # Phase 7 polish: layered persona. When a persona is supplied it
        # renders the full layered system prompt; otherwise fall back to the
        # legacy prefix. If neither, build a default persona from settings.
        self._persona: Persona | None = persona
        if self._persona is None and system_prompt_prefix is None:
            from assistant.config import load_settings
            from assistant.persona import Persona as _Persona

            self._persona = _Persona.from_settings(load_settings())
        self._system_prompt_prefix = (system_prompt_prefix or "").strip()
        self._enable_tts_request = enable_tts_request
        self._tts_voice = tts_voice
        self._tts_speed = tts_speed
        # Phase 6: the MemoryManager facade composes the three memory
        # layers (profile / episodic / working) behind one interface. It
        # wraps whatever stores `memory_stores` carries; if no working
        # store was supplied, build an in-memory one with the session
        # timeout. A None `memory_stores` (tests / minimal boots) yields
        # a no-op facade.
        from assistant.memory import (
            InMemoryEpisodicStore,
            InMemoryKnowledgeStore,
            InMemorySemanticStore,
            MemoryManager,
            MemoryStores,
            WorkingMemoryStore,
        )

        if memory_stores is None:
            working = WorkingMemoryStore(timeout_s=session_timeout_s)
            memory_stores = MemoryStores(
                episodic=InMemoryEpisodicStore(),
                semantic=InMemorySemanticStore(),
                knowledge=InMemoryKnowledgeStore(),
                working=working,
            )
        else:
            working = getattr(memory_stores, "working", None)
            if working is None:
                working = WorkingMemoryStore(timeout_s=session_timeout_s)
                memory_stores.working = working  # type: ignore[attr-defined]
        self.memory = memory_stores
        self.memory_manager = MemoryManager(
            episodic=memory_stores.episodic,
            semantic=memory_stores.semantic,
            knowledge=memory_stores.knowledge,
            working=working,
            episodic_n=episodic_n,
            semantic_top_k=semantic_top_k,
            knowledge_top_k=knowledge_top_k,
            semantic_relevance=semantic_relevance,
            memory_confidence=memory_confidence,
        )
        # TtsService is a CPU-bound synchronous service; we run it in a
        # thread via `asyncio.to_thread` so the event loop isn't blocked.
        # If the caller doesn't supply one, we use the stub so the
        # orchestrator is always usable in tests.
        self._tts_service: TtsService = tts_service or StubTtsService()
        # Dialogue layer — extracts [SPEAK]-tagged utterances from the
        # reasoning stream. The brain is the authoritative source of the
        # spoken text; the shell also has its own copy for offline /
        # debugging modes.
        self._dialogue = DialogueLayer()
        # Phase 5.4: persistent-session lifecycle state. The session_id
        # is captured at `start()` and reused for every `run_turn()`.
        self._session_id: str | None = None
        self._started: bool = False
        # Phase 5.5: the streaming TTS runner for the in-flight turn, so
        # `interrupt()` can cancel it (barge-in) from outside `run_turn`.
        self._active_tts_runner: StreamingTtsRunner | None = None

    # ------------------------------------------------------------------
    # Public API
    # ------------------------------------------------------------------

    @property
    def session_id(self) -> str | None:
        """The current session_id, or None if not started."""
        return self._session_id

    @property
    def is_started(self) -> bool:
        """True if the orchestrator has been started and the reasoning
        runtime session is live. False otherwise."""
        return self._started and self._session_id is not None

    async def start(self) -> str:
        """Bring up the reasoning runtime. Returns the captured session_id.

        Idempotent: a second call returns the existing session_id
        without re-initialising. Callers should pair every `start()`
        with a `stop()`.
        """
        if self._started and self._session_id is not None:
            return self._session_id
        system_prompt = self._initial_system_prompt()
        session_id = str(uuid.uuid4())
        try:
            uuid.UUID(session_id)
        except (ValueError, AttributeError):  # pragma: no cover
            session_id = str(uuid.uuid5(uuid.NAMESPACE_URL, session_id))
        await self.backend.start(system_prompt=system_prompt, session_id=session_id)
        self._session_id = session_id
        self._started = True
        log.info(
            "assistant.brain.orchestrator.start",
            session=session_id,
        )
        await self.publisher.publish(
            Message(
                root=BrainStatus(
                    id=uuid.uuid4().hex,
                    state="ready",
                    detail=f"claude_code_session_started:{session_id}",
                )
            )
        )
        await self._shell(
            "claude_code_session_started", {"session": session_id}
        )
        return session_id

    async def run_turn(self, turn: UserTurn) -> list[StreamEvent]:
        """Run one turn on the existing reasoning runtime session.

        Side-effects: writes user + assistant turns to episodic memory;
        drives the streaming TTS runner (speech begins before generation
        completes); emits turn-completed messages via the publisher; runs
        the dialogue layer on every text_delta and emits `speak_delta`.
        """
        if not self._started or self._session_id is None:
            raise RuntimeError(
                "BrainOrchestrator.run_turn() called before start(); "
                "the orchestrator must hold an open reasoning session."
            )
        session_id = self._session_id
        text = (turn.text or "").strip()
        if not text:
            return []

        events: list[StreamEvent] = []

        # 1. Compose per-turn memory context and fold it into the turn.
        original_text = text
        memory_context = await self._compose_turn_context(session_id, text)
        if memory_context:
            text = f"{memory_context}\n\n---\n\nUser: {text}"
            turn = UserTurn(
                text=text,
                session_id=session_id,
                images=turn.images,
                audio_path=turn.audio_path,
            )

        # 2. Reset the dialogue layer for this turn.
        self._dialogue.reset()

        # 3. Emit a "turn started" boundary via the publisher.
        await self._shell(
            "turn_started", {
                "session": session_id,
                "user_text": text[:200],
                "ts_ms": _now_ms(),
            }
        )

        # 4. Streaming TTS runner — synthesises sentences as they arrive
        #    so the avatar begins speaking before the model finishes.
        tts_runner: StreamingTtsRunner | None = None
        if self._enable_tts_request:
            tts_runner = StreamingTtsRunner(
                publisher=self.publisher,
                tts_service=self._tts_service,
                voice=self._tts_voice,
                speed=self._tts_speed,
            )
            tts_runner.start()
            self._active_tts_runner = tts_runner

        # 5. Stream backend events.
        full_text_parts: list[str] = []
        spoken_text_parts: list[str] = []
        tool_calls: list[dict] = []
        tool_results: list[dict] = []
        sentence_buffer = ""
        interrupted = False

        try:
            stream = self.backend.send(turn)
            try:
                async for event in stream:
                    events.append(event)
                    if event.type == "text_delta" and event.text:
                        full_text_parts.append(event.text)
                        # Run the dialogue layer on the raw token. The layer
                        # extracts [SPEAK]-tagged utterances.
                        spoken = self._dialogue.process_token(event.text)
                        if spoken:
                            spoken_text_parts.append(spoken)
                            await self._shell(
                                "speak_delta",
                                {"text": spoken, "session": session_id}
                            )
                            # Feed the streaming TTS runner: segment the
                            # spoken stream into complete sentences and
                            # synthesise each the moment it closes.
                            if tts_runner is not None:
                                sentence_buffer += spoken
                                complete, sentence_buffer = _segment_sentences(sentence_buffer)
                                for s in complete:
                                    tts_runner.enqueue_sentence(s)
                    elif event.type == "thinking_delta":
                        # NEVER reach the user. Log only.
                        log.debug("assistant.brain.orchestrator.thinking")
                    elif event.type == "tool_use":
                        tool_calls.append(
                            {"id": event.tool_use_id, "name": event.tool_name,
                             "input": event.tool_input}
                        )
                        await self._shell(
                            "tool_use",
                            {"id": event.tool_use_id, "name": event.tool_name,
                             "session": session_id}
                        )
                        # Defense-in-depth: the orchestrator also runs the
                        # permission policy; the backend's MCP gate runs it
                        # BEFORE execution too.
                        decision = evaluate_permissions(
                            tool_name=event.tool_name or "",
                            tool_input=dict(event.tool_input or {}),
                        )
                        if decision.type == "permission_request":
                            await self._shell(
                                "permission_request",
                                {
                                    "id": decision.permission_request_id,
                                    "tool": decision.permission_tool_name,
                                    "session": session_id,
                                }
                            )
                    elif event.type == "tool_result":
                        tool_results.append(
                            {"id": event.tool_use_id, "content": event.tool_result_text,
                             "is_error": event.is_error}
                        )
                        await self._shell(
                            "tool_result",
                            {"id": event.tool_use_id,
                             "is_error": event.is_error,
                             "session": session_id}
                        )
                    elif event.type == "permission_request":
                        await self._shell(
                            "permission_request",
                            {
                                "id": event.permission_request_id,
                                "tool": event.permission_tool_name,
                                "session": session_id,
                            }
                        )
                    elif event.type == "permission_decision":
                        await self._shell(
                            "permission_decision",
                            {"tool": event.permission_tool_name, "session": session_id}
                        )
                    elif event.type == "error":
                        log.warning(
                            "assistant.brain.orchestrator.error_event",
                            code=event.error_code, message=event.error_message,
                        )
                        await self._shell(
                            "turn_error",
                            {"code": event.error_code, "message": event.error_message,
                             "session": session_id}
                        )
                    elif event.type == "interrupt":
                        interrupted = True
                        log.info("assistant.brain.orchestrator.interrupted")
                        # Flush any buffered spoken text (partial speech).
                        tail = self._dialogue.flush()
                        if tail:
                            spoken_text_parts.append(tail)
                            await self._shell(
                                "speak_delta",
                                {"text": tail, "session": session_id}
                            )
                        # Cancel the streaming TTS worker — no queued audio
                        # plays after a barge-in.
                        if tts_runner is not None:
                            await tts_runner.cancel()
                            self._active_tts_runner = None
                        break
                    elif event.type == "end":
                        # Flush any buffered spoken text.
                        tail = self._dialogue.flush()
                        if tail:
                            spoken_text_parts.append(tail)
                            await self._shell(
                                "speak_delta",
                                {"text": tail, "session": session_id}
                            )
                            if tts_runner is not None:
                                sentence_buffer += tail
                        # Drain the sentence buffer into the streaming TTS
                        # runner, then await the last audio.
                        if tts_runner is not None:
                            if sentence_buffer.strip():
                                tts_runner.enqueue_sentence(sentence_buffer)
                                sentence_buffer = ""
                            await tts_runner.flush()
                            self._active_tts_runner = None
                        await self._shell(
                            "stream_end", {"session": session_id}
                        )
                        break
            finally:
                # Explicitly close the backend stream generator so its
                # cleanup (cancelling the in-flight HTTP request, releasing
                # the lock) runs deterministically. CPython schedules
                # `aclose()` as a background task when the `async for`
                # breaks; we must await it — barge-in depends on it.
                #
                # Barge-in fix (Phase 6): a backend whose stream is
                # mid-cancellation (PydanticAI's `run_stream`/`Graph.iter`)
                # can raise `GeneratorExit` or `RuntimeError('aclose():
                # asynchronous generator is already running')` from
                # `aclose()`. `GeneratorExit` is a BaseException, so the
                # old `except Exception` let it escape and corrupt the
                # turn (shell stuck in Error, no response). Close is
                # best-effort: catch BaseException and move on.
                try:
                    await stream.aclose()
                except BaseException:  # noqa: BLE001, S110
                    pass
        except Exception as exc:
            # Surface the error to the shell so it can transition
            # to Error state and the user sees a graceful failure.
            log.exception("assistant.brain.orchestrator.stream_failed")
            if tts_runner is not None:
                await tts_runner.cancel()
                self._active_tts_runner = None
            await self._shell(
                "claude_code_error",
                {"code": "stream_error",
                 "message": str(exc),
                 "session": session_id}
            )
            raise

        # 6. Memory write. Persist the FULL raw text (with [SPEAK] tags)
        #    so the next turn's memory context can include the reasoning
        #    if it becomes relevant. The user-text side stores the
        #    ORIGINAL utterance (not the augmented form).
        full_text = "".join(full_text_parts).strip()
        spoken_text = "".join(spoken_text_parts).strip()
        turn_index = int(time.time() * 1000) % (1 << 24)
        await self._persist(
            session_id=session_id,
            user_text=original_text,
            assistant_text=full_text,
            tool_calls=tool_calls,
            tool_results=tool_results,
            turn_index=turn_index,
        )
        # Phase 7 polish: extract durable facts from the model's internal
        # [MEMORY] notes (outside [SPEAK]) and persist the accepted ones as
        # profile facts. Filtering happens in MemoryManager.remember_notes.
        notes = extract_memory_notes(full_text)
        if notes:
            await self.memory_manager.remember_notes(notes)

        # 7. Turn completed. The shell uses this to close the turn handle.
        #    If the turn was interrupted, `interrupted` is true and no
        #    audio was queued after the barge-in.
        await self._shell(
            "turn_completed",
            {
                "session": session_id,
                "assistant_chars": len(full_text),
                "spoken_chars": len(spoken_text),
                "tool_call_count": len(tool_calls),
                "interrupted": "1" if interrupted else "0",
            }
        )
        return events

    async def stop(self) -> None:
        """Disconnect the reasoning runtime. Idempotent."""
        if not self._started:
            return
        try:
            if self._active_tts_runner is not None:
                await self._active_tts_runner.cancel()
                self._active_tts_runner = None
            await self.backend.stop()
        finally:
            self._started = False
            session_id = self._session_id
            self._session_id = None
            log.info(
                "assistant.brain.orchestrator.stop",
                session=session_id,
            )

    async def interrupt(self) -> None:
        """Cancel the in-flight turn (barge-in).

        Cancels the backend's reasoning stream AND the streaming TTS
        runner. Idempotent. Safe to call when nothing is in flight.
        """
        if self._active_tts_runner is not None:
            try:
                await self._active_tts_runner.cancel()
            except Exception as exc:  # noqa: BLE001
                log.warning(
                    "assistant.brain.orchestrator.tts_interrupt_failed",
                    error=str(exc),
                )
            self._active_tts_runner = None
        try:
            await self.backend.interrupt()
        except Exception as exc:  # noqa: BLE001
            log.warning(
                "assistant.brain.orchestrator.interrupt_failed",
                error=str(exc),
            )

    # ------------------------------------------------------------------
    # Helpers
    # ------------------------------------------------------------------

    def _initial_system_prompt(self) -> str:
        """The fixed-at-start system prompt.

        Per-turn memory is added inside `run_turn` as a turn-text prefix.
        With a persona, the prompt is the layered identity/personality/
        behaviour/speech/memory stack; without one it is the raw prefix.
        """
        if self._persona is not None:
            return self._persona.system_prompt()
        return self._system_prompt_prefix

    async def _compose_turn_context(self, session_id: str, user_text: str) -> str:
        """Compose a per-turn memory context string that is folded
        into the user message. Returns "" if there is no
        retrievable context.

        Phase 6: delegates to the `MemoryManager` facade so memory
        stays provider-independent and the three layers (profile /
        episodic / working) are composed in one place. Working-memory
        activity is also recorded here so the session stays alive.
        """
        try:
            return await self.memory_manager.build_turn_context(
                session_id, user_text
            )
        except Exception as exc:  # noqa: BLE001
            log.warning(
                "assistant.brain.orchestrator.memory.context_failed",
                error=str(exc),
            )
            return ""

    async def _shell(self, payload_type: str, payload: dict) -> None:
        """Publish one structured event to the shell publisher.

        Uses `Hello` as the carrier so we stay inside the existing
        discriminated-union IPC envelope (the shell decodes by the
        leading type in `Hello.world`).
        """
        msg = Hello(
            id=uuid.uuid4().hex,
            world=f"{payload_type}|" + "|".join(
                f"{k}={_safe(v)}" for k, v in payload.items()
            ),
        )
        await self.publisher.publish(Message(root=msg))

    async def _persist(
        self,
        *,
        session_id: str,
        user_text: str,
        assistant_text: str,
        tool_calls: list[dict],
        tool_results: list[dict],
        turn_index: int,
    ) -> None:
        # Phase 6: persist through the MemoryManager facade (episodic
        # append + a working-memory note that keeps the session alive).
        await self.memory_manager.append_turn(
            session_id=session_id,
            user_text=user_text,
            assistant_text=assistant_text,
            turn_index=turn_index,
            tool_calls=tool_calls,
            tool_results=tool_results,
        )
        # Record session activity + a compact working-memory note so the
        # next turn (no wake phrase needed) can pick up the context.
        try:
            self.memory_manager.touch_session(
                session_id,
                "last_question",
                user_text[:200],
            )
        except Exception as exc:  # noqa: BLE001
            log.warning(
                "assistant.brain.orchestrator.persist.working_failed",
                error=str(exc),
            )
