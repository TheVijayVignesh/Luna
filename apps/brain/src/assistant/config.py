"""Typed settings backed by pydantic-settings. Reads TOML + env, with Keychain as the
authoritative source for API keys."""

from __future__ import annotations

import json
import os
from functools import lru_cache
from pathlib import Path
from typing import Literal

from pydantic import BaseModel, Field
from pydantic_settings import BaseSettings, SettingsConfigDict, TomlConfigSettingsSource

from assistant.paths import CONFIG_PATH


class VoiceConfig(BaseModel):
    wake_word: str = "hey assistant"
    wake_word_models: list[str] = Field(
        default_factory=lambda: ["hey_jarvis"]
    )  # openwakeword model ids
    stop_word: str = "thanks"
    vad_threshold: float = 0.5
    tts_voice: str = "af_heart"
    tts_speed: float = 1.0
    tts_backend: Literal["kokoro", "elevenlabs", "openai", "cartesia"] = "kokoro"
    forward_pcm_to_brain: bool = True  # Phase 1.1: PCM forwarded per ADR-018


class LLMConfig(BaseModel):
    """Reasoning-provider settings (Phase 5.5 — provider-independent brain).

    The brain runtime is provider-agnostic; the only provider-specific
    surface is a thin OpenAI-compatible client. Today that client is
    pointed at MiniMax (see ADR-026; ADR-032 migrates the default model to
    `MiniMax-M2.7-highspeed`). Swapping providers means changing
    `base_url` + `model` + `api_key` here — nothing above the backend
    layer changes.
    """

    provider: str = "openai-compatible"
    base_url: str = "https://api.minimax.io/v1"
    # ADR-032: MiniMax-M2.7-highspeed — the low-latency M2.7 variant
    # (~100 tps, 204,800-token context, same quality as M2.7). M3 stays
    # available by setting `model = "MiniMax-M3"` here.
    model: str = "MiniMax-M2.7-highspeed"
    # Read from ~/.assistant/config.toml [llm] api_key or the
    # ASSISTANT_LLM_API_KEY env var. Never committed, never logged.
    api_key: str = ""
    # Cap the in-memory conversation history we replay per turn.
    max_history_messages: int = 24
    # Reasoning models interleave `<think>…</think>` blocks into the text
    # stream. The companion never hears those blocks (the dialogue layer +
    # streaming think stripper drop them). For MiniMax-M3, `thinking:
    # {"type": "disabled"}` skips them entirely (lower latency); for M2.x
    # models the flag is ACCEPTED but IGNORED — thinking stays on, so the
    # streaming `<think>` stripper in `pydantic_backend.py` is the real
    # safety net (ADR-032). This stays on for M3 / future providers.
    disable_thinking: bool = True


class MemoryConfig(BaseModel):
    semantic_top_k: int = 8
    episodic_n: int = 10
    knowledge_top_k: int = 8
    prune_threshold: float = 0.15
    # Minimum relevance score for a semantic hit to be injected as a
    # "related memory" (0..1 cosine similarity floor). Memories below the
    # bar are dropped so the context never drowns in unrelated chunks.
    semantic_relevance: float = 0.35
    # Confidence floor for an extracted [MEMORY] note to be persisted as a
    # durable profile fact. Below the bar the note is ignored (noise guard).
    memory_confidence: float = 0.6
    # What the companion is allowed to remember (persona memory layer).
    remember_preferences: bool = True
    remember_projects: bool = True
    remember_recurring_workflows: bool = True
    # Conversation session: inactivity (seconds) before the session and its
    # working memory expire. Mirrors the shell's `sessionTimeoutMs`; the
    # brain keeps a parallel timer so working memory is cleared even if the
    # shell is absent.
    session_timeout_s: float = 480.0  # 8 minutes


class AssistantConfig(BaseModel):
    """The companion's identity — who it is and where it lives.

    Drives the System Identity layer of the persona prompt. Future
    companions change this block (and `[personality]`/`[speech]`), not the
    orchestration code.
    """

    name: str = "Luna"
    description: str = (
        "You are calm, warm, curious, reliable, patient, and helpful."
    )


class PersonalityConfig(BaseModel):
    """Personality scalars (0..1) rendered into the Personality layer.

    Changing these changes how the companion feels WITHOUT touching
    orchestration code. Each axis maps to natural-language prose in
    `assistant.persona`.
    """

    warmth: float = Field(default=0.8, ge=0.0, le=1.0)
    curiosity: float = Field(default=0.7, ge=0.0, le=1.0)
    humour: float = Field(default=0.35, ge=0.0, le=1.0)
    enthusiasm: float = Field(default=0.5, ge=0.0, le=1.0)
    formality: float = Field(default=0.1, ge=0.0, le=1.0)
    verbosity: float = Field(default=0.35, ge=0.0, le=1.0)


class SpeechConfig(BaseModel):
    """Spoken-output preferences rendered into the Speech Style layer.

    Everything the companion says is read aloud by Kokoro, so these tune
    how the prose is shaped for listening.
    """

    contractions: bool = True
    expressive_level: float = Field(default=0.6, ge=0.0, le=1.0)
    pacing: float = Field(default=0.5, ge=0.0, le=1.0)


class SessionConfig(BaseModel):
    """Continuous-conversation session settings (brain side)."""

    timeout_s: float = 480.0  # 8 minutes of inactivity before session ends


class McpConfig(BaseModel):
    enabled: list[str] = Field(
        default_factory=lambda: [
            "filesystem",
            "memory",
            "apple",
            "screen",
            "git",
            "github",
            "playwright",
            "tesseract",
        ]
    )


class SkillsConfig(BaseModel):
    enabled: list[str] = Field(
        default_factory=lambda: [
            "morning_routine",
            "summarize_pdf",
            "research_paper",
            "coding_session",
            "benchmark_model",
        ]
    )


class Settings(BaseSettings):
    model_config = SettingsConfigDict(
        env_prefix="ASSISTANT_",
        env_nested_delimiter="__",
        extra="ignore",
    )

    @classmethod
    def settings_customise_sources(
        cls,
        settings_cls,
        init_settings,
        env_settings,
        dotenv_settings,
        file_secret_settings,
    ):
        return (
            init_settings,
            env_settings,
            dotenv_settings,
            file_secret_settings,
            TomlConfigSettingsSource(settings_cls, toml_file=str(CONFIG_PATH)),
        )

    log_level: Literal["DEBUG", "INFO", "WARNING", "ERROR"] = "INFO"

    # IPC
    ipc_socket_path: Path = Path("/tmp/assistant.sock")
    audio_socket_path: Path = Path("/tmp/assistant-audio.sock")

    # Legacy Anthropic/Claude overlay (resolved from ~/.claude/settings.json
    # at boot; no hardcoding). Phase 5.5 supersedes these with `llm`.
    api_base: str = ""
    api_key: str = ""

    # Subsystems
    voice: VoiceConfig = VoiceConfig()
    memory: MemoryConfig = MemoryConfig()
    session: SessionConfig = SessionConfig()
    mcp: McpConfig = McpConfig()
    skills: SkillsConfig = SkillsConfig()
    llm: LLMConfig = LLMConfig()
    # Persona (Phase 7 polish): the identity, personality, and speech
    # blocks that render into the layered system prompt. Configurable per
    # companion without touching orchestration code.
    assistant: AssistantConfig = AssistantConfig()
    personality: PersonalityConfig = PersonalityConfig()
    speech: SpeechConfig = SpeechConfig()


@lru_cache(maxsize=1)
def load_settings() -> Settings:
    """Read TOML + env, then overlay the reasoning-provider API key from
    the user's existing Claude config."""
    settings = Settings()
    settings.ipc_socket_path = Path(os.environ.get("ASSISTANT_IPC_SOCK", settings.ipc_socket_path))
    settings.audio_socket_path = Path(
        os.environ.get("ASSISTANT_AUDIO_SOCK", settings.audio_socket_path)
    )

    # Phase 5.5: the reasoning-provider API key is read from the
    # environment or ~/.assistant/config.toml ([llm] api_key). The
    # legacy Claude overlay below fills `api_base`/`api_key` when the
    # new `llm` block is absent (backward compat).
    env_key = os.environ.get("ASSISTANT_LLM_API_KEY")
    if env_key:
        settings.llm.api_key = env_key

    if not settings.llm.api_key:
        settings = _overlay_claude_settings(settings)
    return settings


def _overlay_claude_settings(settings: Settings) -> Settings:
    """Pull ANTHROPIC_BASE_URL / ANTHROPIC_AUTH_TOKEN from ~/.claude/settings.json.

    The user runs Claude Code against MiniMax-M3 today. We must respect that, not
    override it. If the file is missing, leave settings.api_base/api_key blank —
    ClaudeCodeBackend will surface that as a clear, actionable error at first use.
    """
    path = Path.home() / ".claude" / "settings.json"
    if not path.exists():
        return settings
    try:
        data = json.loads(path.read_text())
    except (OSError, json.JSONDecodeError):
        return settings
    env = data.get("env") or {}
    if not settings.api_base:
        settings.api_base = env.get("ANTHROPIC_BASE_URL", "")
    if not settings.api_key:
        settings.api_key = env.get("ANTHROPIC_AUTH_TOKEN", "")
    if not settings.llm.api_key:
        settings.llm.api_key = env.get("ANTHROPIC_AUTH_TOKEN", "")
    if not settings.llm.base_url:
        base = env.get("ANTHROPIC_BASE_URL", "")
        if base:
            settings.llm.base_url = base
    if not settings.log_level and env.get("CLAUDE_CODE_LOG_LEVEL"):
        settings.log_level = env["CLAUDE_CODE_LOG_LEVEL"]  # type: ignore[assignment]
    return settings


def reload_settings() -> Settings:
    """Clear the lru_cache and re-read."""
    load_settings.cache_clear()
    return load_settings()
