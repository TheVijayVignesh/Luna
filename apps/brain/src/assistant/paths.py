"""Filesystem layout for the assistant's user data."""

from __future__ import annotations

import os
from pathlib import Path

ASSISTANT_HOME: Path = Path(
    os.environ.get("ASSISTANT_HOME", Path.home() / ".assistant"),
).expanduser()

DATA_DIR: Path = ASSISTANT_HOME / "data"
MODELS_DIR: Path = ASSISTANT_HOME / "models"
LOGS_DIR: Path = ASSISTANT_HOME / "logs"
PLUGINS_DIR: Path = ASSISTANT_HOME / "plugins"
SKILLS_DIR: Path = ASSISTANT_HOME / "skills"
CONFIG_PATH: Path = ASSISTANT_HOME / "config.toml"
INSTALL_STATE_PATH: Path = ASSISTANT_HOME / "install.json"

# macOS Application Support is the canonical location Apple expects app data in.
# We mirror that here so the assistant shows up in `~/Library/Application Support`.
MACOS_APP_SUPPORT: Path = Path.home() / "Library" / "Application Support" / "assistant"
MODELS_DIR_MACOS: Path = MACOS_APP_SUPPORT / "models"
LOGS_DIR_MACOS: Path = MACOS_APP_SUPPORT / "logs"


def ensure_paths() -> None:
    """Create every directory the assistant relies on. Idempotent."""
    for d in (
        ASSISTANT_HOME,
        DATA_DIR,
        MODELS_DIR,
        LOGS_DIR,
        PLUGINS_DIR,
        SKILLS_DIR,
        MACOS_APP_SUPPORT,
        MODELS_DIR_MACOS,
        LOGS_DIR_MACOS,
    ):
        d.mkdir(parents=True, exist_ok=True)
