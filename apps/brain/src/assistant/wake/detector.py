"""Wake-word detector boundary layer.

This module defines a `WakeWordDetector` Protocol plus an
`OpenWakeWordDetector` implementation. Per ADR-018, the wake-word runs in
Python (the brain) today because:

* No production-grade Core ML / Swift port of `openWakeWord` exists in
  the Apple ecosystem that handles the mel-spectrogram feature
  extractor + LSTM classifier pipeline.
* `onnxruntime-swift` is untested in the Apple core stack for this
  workload.
* Apple's `SpeechDetector` supports built-in keywords ("Hey Siri") but
  not custom user-trained keywords in macOS 14/15/26.

**Future-migration contract**: a future Swift/Core ML implementation can
slot in by:

  1. Implementing the same `WakeWordDetector` Protocol,
  2. Reading the same PCM stream the Swift audio bridge publishes today
     over IPC (`AudioFrame`),
  3. Emitting the same `WakeWord` event via the existing publisher,
  4. Leaving everything else (publisher bus, IPC envelope, shell
     subscriber, IPC contract) untouched.

Today the production detector is `OpenWakeWordDetector`. When the model
weights haven't been downloaded yet, the orchestrator transparently
substitutes `NullWakeWordDetector` and logs a warning.
"""

from __future__ import annotations

import asyncio
import base64
import logging
import time
from typing import Protocol, runtime_checkable

import numpy as np
import structlog

from assistant.brain.types import WakeWord as WakeWordMessage

log = structlog.get_logger("assistant.wake")


@runtime_checkable
class WakeWordDetector(Protocol):
    """Performs wake-word detection on a stream of 16 kHz mono Float32 PCM.

    Implementations MUST:
      * Consume audio samples in small chunks (~20 ms frames).
      * Be safe to call from inside the brain's running asyncio loop.
      * Emit zero or more `WakeWordMessage` per call (typically 0 or 1).
      * Carry their own state across calls (LSTM, ring buffer, …).
    """

    name: str

    async def warmup(self) -> None:
        """Load any models, validate environment. Called once at startup."""

    def process_frame(self, samples: np.ndarray) -> list[WakeWordMessage]:
        """Push one mono 16 kHz Float32 frame. Return any wake matches."""
        ...

    def reset(self) -> None:
        """Clear internal state (called between user sessions)."""


class NullWakeWordDetector:
    """No-op detector used until the real model is loaded or is unavailable.

    Lets the rest of the pipeline run without a wake word (e.g. when the
    user hasn't downloaded the model yet, or in CI smoke tests).
    """

    name = "NullWakeWordDetector"

    async def warmup(self) -> None:
        return None

    def process_frame(self, samples: np.ndarray) -> list[WakeWordMessage]:
        return []

    def reset(self) -> None:
        return None


class OpenWakeWordDetector:
    """Production wake-word detection via `openwakeword` (Apache-2.0).

    Loads the model specified in `Settings.voice.wake_word` (default
    "hey_assistant_v0") on `warmup()`. Inference runs on CPU by default
    via `onnxruntime` — Apple Silicon gets a meaningful boost at
    `~1 ms` per inference on the "hey_assistant" lightweight model.

    Each `process_frame` call accumulates a 80 ms window (4 frames) before
    running inference, matching `openwakeword`'s reference VAD-free path.
    """

    name = "OpenWakeWordDetector"

    def __init__(self, models: list[str]) -> None:
        self._models = models or ["hey_jarvis"]
        self._model = None
        self._buffer = np.zeros((0,), dtype=np.float32)
        self._frame_count = 0

    async def warmup(self) -> None:
        # Avoid blocking the asyncio loop on disk I/O and heavy imports.
        await asyncio.to_thread(self._load_model)

    def _load_model(self) -> None:
        try:
            from openwakeword.model import Model  # noqa: F401  (verified import)
            from openwakeword import utils as oww_utils
        except ImportError as exc:  # pragma: no cover
            log.warning(
                "assistant.wake.openwakeword.missing",
                error=str(exc),
                hint="install with `uv pip install openwakeword`",
            )
            self._model = None
            return
        try:
            # ``openwakeword.model.Model`` accepts a list of model names and
            # downloads them on first call. We pin the chunk_size to 1280
            # samples (80 ms) which matches the model training window.
            from openwakeword.model import Model
            self._model = Model(
                wakeword_models=self._models,
                inference_framework="onnx",
                chunk_size=1280,
            )
            log.info(
                "assistant.wake.openwakeword.loaded",
                models=self._models,
            )
        except Exception as exc:  # pragma: no cover - depends on env
            log.warning("assistant.wake.openwakeword.load_failed", error=str(exc))
            self._model = None

    def process_frame(self, samples: np.ndarray) -> list[WakeWordMessage]:
        if self._model is None:
            return []

        # Accumulate frames until we have at least 80 ms buffered, then
        # call the model. The model itself is incremental and tolerates
        # longer buffers up to ~1 s.
        self._buffer = np.concatenate([self._buffer, samples.astype(np.float32)])
        self._frame_count += 1

        if self._buffer.shape[0] < 1280 or self._frame_count % 4 != 0:
            return []

        # ``openwakeword`` returns a dict {model_name: score}.
        try:
            scores = self._model.predict(self._buffer)
        except Exception as exc:
            log.warning("assistant.wake.openwakeword.predict_error", error=str(exc))
            return []

        # Keep only the trailing 1 s in the buffer to bound memory.
        max_buf = 16_000  # 1 s at 16 kHz
        if self._buffer.shape[0] > max_buf:
            self._buffer = self._buffer[-max_buf:]

        out: list[WakeWordMessage] = []
        threshold = 0.5
        ts_ms = int(time.time() * 1000)
        for name, score in scores.items():
            if score >= threshold:
                out.append(
                    WakeWordMessage(
                        id=str(uuid4_()),
                        word=name,
                        confidence=float(score),
                        model_id=f"openwakeword/{name}",
                        ts_ms=ts_ms,
                    )
                )
                log.info(
                    "assistant.wake.match",
                    word=name,
                    score=float(score),
                )
        return out

    def reset(self) -> None:
        self._buffer = np.zeros((0,), dtype=np.float32)
        self._frame_count = 0


def uuid4_() -> str:
    import uuid
    return uuid.uuid4().hex


# ---- audio-frame decoding helper --------------------------------------------


def decode_audio_frame(payload_b64: str, sample_rate_hz: int) -> np.ndarray:
    """Decode a base64-encoded little-endian Float32 mono PCM frame into
    an `np.ndarray` of dtype `float32` (the dtype `openwakeword` expects)."""
    raw = base64.b64decode(payload_b64)
    return np.frombuffer(raw, dtype="<f4").astype(np.float32)
