"""Entrypoint: `python -m assistant` or installed `assistant` script.

Phase 1 also launches the audio-bridge client so the brain can fan voice
events out to all Tauri-shell subscribers via the publisher bus.

Phase 1.1 (ADR-018) also configures the openWakeWord-based wake-word
detector at startup, which runs on the PCM frames the bridge forwards.

Phase 5.4 also constructs the `BrainOrchestrator` (the persistent
Claude Code session) and registers it with the IPC server. The
orchestrator is the brain's reasoning engine; it's started ONCE at
app launch and shut down ONCE at app exit. Every user turn
delivered over IPC reuses the same session.
"""

from __future__ import annotations

import asyncio
import os
import sys
from pathlib import Path
from typing import Any

import structlog

from assistant.brain.backend import get_backend
from assistant.brain.orchestrator import BrainOrchestrator
from assistant.config import Settings, load_settings
from assistant.ipc.publisher import get_publisher
from assistant.ipc.server import run_server, set_brain_orchestrator
from assistant.logging import configure_logging
from assistant.mcp import default_registry
from assistant.mcp.permissions import evaluate as evaluate_permissions
from assistant.memory import (
    InMemoryKnowledgeStore,
    LanceDBSemanticStore,
    MemoryStores,
    SQLiteEpisodicStore,
)
from assistant.paths import ASSISTANT_HOME, MACOS_APP_SUPPORT, ensure_paths
from assistant.shutdown import install_signal_handlers
from assistant.voice.orchestrator import configure_wake_word

log = structlog.get_logger("assistant")


async def _spawn_audio_bridge(settings: Settings) -> None:
    """Launch the Swift audio bridge as a child process.

    The bridge connects BACK to the brain as a client on the audio socket
    and pushes mic frames + VAD/STT events. It is a long-lived sidecar; the
    brain supervises nothing (the bridge reconnects with backoff on its own).

    Binary resolution order:
      1. ASSISTANT_AUDIO_BRIDGE env var (explicit path).
      2. <cwd>/apps/audio-bridge/.build/debug/assistant-audio-bridge (dev).
      3. ~/Library/Application Support/assistant/bin/assistant-audio-bridge.
    If none is found, voice input is unavailable but the app still runs.
    """
    candidates = [
        os.environ.get("ASSISTANT_AUDIO_BRIDGE", ""),
        str(_project_root() / "apps/audio-bridge/.build/debug/assistant-audio-bridge"),
        str(MACOS_APP_SUPPORT / "bin" / "assistant-audio-bridge"),
    ]
    bridge = next((p for p in candidates if p and Path(p).exists()), None)
    if bridge is None:
        log.warning(
            "assistant.audio_bridge.not_found",
            hint="set ASSISTANT_AUDIO_BRIDGE or build apps/audio-bridge",
        )
        return
    try:
        home = os.environ.get("ASSISTANT_HOME", str(Path.home() / ".assistant"))
        log_path = Path(home) / "logs" / "audio-bridge.log"
        log_path.parent.mkdir(parents=True, exist_ok=True)
        log_fh = open(log_path, "a")
        proc = await asyncio.create_subprocess_exec(
            bridge,
            "--model", "tiny.en",
            "--audio-socket", str(settings.audio_socket_path),
            "--wake-phrases", settings.voice.wake_word,
            stdout=log_fh,
            stderr=log_fh,
        )
        log.info(
            "assistant.audio_bridge.spawned",
            path=bridge,
            pid=proc.pid,
            log=str(log_path),
        )
    except Exception as exc:  # noqa: BLE001
        log.warning("assistant.audio_bridge.spawn_failed", error=str(exc))


def _project_root() -> Path:
    """Walk up from cwd to the repo root (where apps/brain/pyproject.toml lives)."""
    root_env = os.environ.get("ASSISTANT_ROOT")
    if root_env:
        return Path(root_env)
    cur = Path.cwd()
    for _ in range(5):
        if (cur / "apps" / "brain" / "pyproject.toml").exists():
            return cur
        cur = cur.parent
    return Path.cwd()


async def _build_orchestrator(settings: Settings) -> BrainOrchestrator:
    """Construct the persistent-session orchestrator.

    The orchestrator owns the Brain Runtime (the provider-independent
    reasoning engine). The backend is constructed first (Phase 5.5:
    `PydanticAgentBackend` — PydanticAI + an OpenAI-compatible provider);
    the orchestrator wraps it with the dialogue layer, memory
    integration, streaming TTS, and IPC fan-out. The result is
    registered with the IPC server so `UserTurnMsg` frames are routed
    to `run_turn()`.

    If the pydantic-ai framework is not installed, `start()` raises and
    the IPC server returns a typed error on the first turn, which the
    shell surfaces as `claude_code_error`; the FSM transitions to Error.
    A manual restart picks up the real backend once installed.
    """
    publisher = get_publisher()
    # Build the memory bundle from the project's default
    # paths. The brain persists episodic + semantic memory
    # under ~/.assistant/data/; the knowledge store is
    # in-memory for now (a future chunk can swap in LanceDB).
    from assistant.memory.embeddings import BgeSmallEmbedder
    from assistant.memory.working import WorkingMemoryStore
    from assistant.paths import DATA_DIR

    episodic_path = str(DATA_DIR / "episodic.sqlite3")
    semantic_dir = str(DATA_DIR / "semantic.lance")
    episodic = SQLiteEpisodicStore(episodic_path)
    embedder = BgeSmallEmbedder()
    semantic = LanceDBSemanticStore(semantic_dir, embedder=embedder)
    knowledge = InMemoryKnowledgeStore()
    # Phase 6: session-scoped working memory. Cleared when the
    # conversation session expires (session_timeout_s).
    working = WorkingMemoryStore(timeout_s=settings.session.timeout_s)
    memory = MemoryStores(
        episodic=episodic,
        semantic=semantic,
        knowledge=knowledge,
        working=working,
    )
    # Pre-warm the embedding model in a thread so the first turn's memory
    # lookup isn't dominated by a one-time model load.
    try:
        await asyncio.to_thread(embedder.warmup)
    except Exception as exc:  # noqa: BLE001
        log.warning("assistant.memory.embedder.warmup_failed", error=str(exc))
    backend: Any = get_backend()
    # Wire the curated MCP registry + permission gate into the backend.
    # `set_permission_hook` runs the policy before every tool executes.
    try:
        backend.register_mcp_registry(default_registry())
        backend.set_permission_hook(evaluate_permissions)
    except Exception as exc:  # noqa: BLE001
        log.warning("assistant.brain.mcp.wire_failed", error=str(exc))
    # Real Kokoro TTS (production). The model path resolution covers the
    # macOS Application Support location. If the model isn't installed the
    # orchestrator's StreamingTtsRunner falls back to the stub so the
    # pipeline keeps flowing.
    from assistant.tts import KokoroTtsService

    tts_service = KokoroTtsService(default_voice=settings.voice.tts_voice)
    # Phase 7 polish: the layered persona (identity/personality/behaviour/
    # speech/memory) drives the system prompt. Configurable in
    # ~/.assistant/config.toml ([assistant]/[personality]/[speech]/[memory])
    # without touching orchestration code.
    from assistant.persona import Persona

    orchestrator = BrainOrchestrator(
        backend=backend,
        memory_stores=memory,
        publisher=publisher,
        tts_service=tts_service,
        tts_voice=settings.voice.tts_voice,
        tts_speed=settings.voice.tts_speed,
        persona=Persona.from_settings(settings),
        semantic_relevance=settings.memory.semantic_relevance,
        memory_confidence=settings.memory.memory_confidence,
    )
    set_brain_orchestrator(orchestrator)
    return orchestrator


async def _run() -> None:
    settings = load_settings()
    ensure_paths()
    configure_logging(settings.log_level)
    log.info(
        "assistant.boot",
        home=str(ASSISTANT_HOME),
        audio_socket=str(settings.audio_socket_path),
    )

    install_signal_handlers()

    # Touch the publisher so it's a singleton ready before either task starts.
    get_publisher()

    # Configure the wake-word detector (openWakeWord per ADR-018).
    # If the package or model isn't available we fall back to NullWakeWordDetector
    # and the rest of the pipeline keeps running.
    await configure_wake_word(models=settings.voice.wake_word_models)

    # Phase 5.4/5.5: build the BrainOrchestrator (the persistent
    # reasoning-runtime session) and register it with the IPC server
    # BEFORE any turns arrive. The orchestrator's `start()` is called
    # once at app launch; it captures the session_id and emits
    # `claude_code_session_started` + `BrainStatus` events so the shell
    # can transition the FSM out of Disconnected.
    orchestrator = await _build_orchestrator(settings)
    try:
        await orchestrator.start()
        log.info(
            "assistant.brain.orchestrator.ready",
            session=orchestrator.session_id,
        )
    except Exception as exc:  # noqa: BLE001
        # Claude Code failed to launch. The orchestrator is
        # still registered; the IPC server will return a
        # typed error on the first turn, which the shell
        # will surface as `claude_code_error`. The brain
        # stays up so a future turn can succeed if Claude
        # Code recovers (e.g. via a manual restart).
        log.error(
            "assistant.brain.orchestrator.start_failed",
            error=str(exc),
        )

    try:
        # Launch the Swift audio bridge (it connects back as a client on the
        # audio socket). Failures are non-fatal — the app runs without voice
        # input.
        await _spawn_audio_bridge(settings)

        # Run the IPC server on BOTH sockets: the Tauri shell
        # (`/tmp/assistant.sock`, broadcast-subscribed) and the Swift audio
        # bridge (`/tmp/assistant-audio.sock`, send-only). The Swift bridge
        # CONNECTS to the brain as a client and pushes mic frames + VAD/STT
        # events; the brain is the single server. (The pre-5.5
        # `run_audio_client` connected to a bridge-side server that never
        # existed — the bridge is a client, so the brain must listen.)
        await asyncio.gather(
            run_server(socket_path=str(settings.ipc_socket_path), subscribe=True),
            run_server(socket_path=str(settings.audio_socket_path), subscribe=False),
        )
    finally:
        # Phase 5.4: shut down the orchestrator on exit so
        # Claude Code is disconnected cleanly. The
        # try/finally ensures this runs even on signal.
        try:
            await orchestrator.stop()
        except Exception as exc:  # noqa: BLE001
            log.warning(
                "assistant.brain.orchestrator.stop_failed",
                error=str(exc),
            )
        set_brain_orchestrator(None)


def main() -> None:
    try:
        asyncio.run(_run())
    except KeyboardInterrupt:
        log.info("assistant.interrupted")
        sys.exit(0)


if __name__ == "__main__":
    main()
