"""Signal handling for clean shutdown of the asyncio loop."""

from __future__ import annotations

import asyncio
import signal

import structlog

log = structlog.get_logger("assistant.shutdown")


def install_signal_handlers() -> None:
    """Install SIGINT/SIGTERM handlers that request a graceful shutdown."""
    loop = asyncio.get_running_loop()

    def _stop() -> None:
        log.info("assistant.shutdown.requested")
        for task in asyncio.all_tasks(loop=loop):
            task.cancel()

    try:
        loop.add_signal_handler(signal.SIGINT, _stop)
        loop.add_signal_handler(signal.SIGTERM, _stop)
    except NotImplementedError:
        # Windows / non-supported platforms: skip silently.
        log.warning("assistant.shutdown.signals_unavailable")
