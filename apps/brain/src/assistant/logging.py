"""Structured logging via structlog. JSON in prod, console in dev."""

from __future__ import annotations

import logging
import os
import sys
from pathlib import Path

import structlog

from assistant.paths import LOGS_DIR

_CONFIGURED = False


def configure_logging(level: str = "INFO") -> None:
    """Configure structlog + stdlib logging exactly once per process."""
    global _CONFIGURED
    if _CONFIGURED:
        return
    _CONFIGURED = True

    log_file = LOGS_DIR / "brain.jsonl"
    log_file.parent.mkdir(parents=True, exist_ok=True)

    # Route structlog THROUGH stdlib so every event reaches BOTH stderr
    # (the supervisor/console) and the JSONL file (for triage).
    share = structlog.stdlib.ProcessorFormatter(
        processor=structlog.processors.JSONRenderer(),
    )

    stderr_handler = logging.StreamHandler(sys.stderr)
    stderr_handler.setFormatter(share)
    file_handler = logging.FileHandler(log_file)
    file_handler.setFormatter(share)

    root = logging.getLogger()
    root.handlers.clear()
    root.addHandler(stderr_handler)
    root.addHandler(file_handler)
    root.setLevel(getattr(logging, level.upper(), logging.INFO))

    structlog.configure(
        processors=[
            structlog.contextvars.merge_contextvars,
            structlog.stdlib.add_log_level,
            structlog.stdlib.PositionalArgumentsFormatter(),
            structlog.processors.TimeStamper(fmt="iso", utc=True),
            structlog.processors.StackInfoRenderer(),
            structlog.processors.format_exc_info,
            structlog.stdlib.ProcessorFormatter.wrap_for_formatter,
        ],
        wrapper_class=structlog.stdlib.BoundLogger,
        logger_factory=structlog.stdlib.LoggerFactory(),
        cache_logger_on_first_use=True,
    )

    # Quiet down noisy third-party loggers by default.
    for noisy in (
        "urllib3",
        "httpx",
        "asyncio",
        "sentence_transformers",
        "huggingface_hub",
    ):
        logging.getLogger(noisy).setLevel(logging.WARNING)


def get_logger(name: str) -> structlog.stdlib.BoundLogger:
    return structlog.get_logger(name)
