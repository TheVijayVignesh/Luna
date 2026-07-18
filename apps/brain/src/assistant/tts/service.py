"""Kokoro 82M TTS service.

Phase 3 ships the production text-to-speech path that consumes the
orchestrator's `tts_request` events and produces IPC events the
audio bridge (and the Tauri shell HUD) consume:

* `TtsStart`  — one per synthesis run, carries voice + sample rate.
* `TtsAudio`  — one per audio chunk, carries base64-encoded Float32
                mono PCM at 24 kHz. `flush=True` on the last chunk of
                a sentence signals "no more audio until the next
                TtsStart".
* `TtsEnd`    — one per synthesis run, signals completion (and whether
                the run was cancelled by barge-in).

Phase 3.2 will use the per-chunk phoneme IDs Kokoro exposes (via its
tokenizer) to drive VRM visemes. We don't need phoneme IDs for the
audio path itself, but we surface them on the `TtsAudio` payload so
the Swift bridge can fan them out to the shell's lip-sync component.
"""

from __future__ import annotations

import asyncio
import base64
import importlib
import os
import time
import uuid
from collections.abc import Iterator
from dataclasses import dataclass, field
from pathlib import Path
from typing import Protocol, runtime_checkable

import structlog

from assistant.brain.types import (
    Message,
    TtsAudio,
    TtsEnd,
    TtsStart,
)
from assistant.paths import MODELS_DIR, MODELS_DIR_MACOS

log = structlog.get_logger("assistant.tts.service")


# ---------------------------------------------------------------------------
# Phoneme → ARKit viseme mapping (Phase 5.5 lip sync)
#
# Kokoro's tokenizer produces IPA phonemes (e.g. "həlˈoʊ! ðɪs ɪz …"). We map
# each IPA character to an ARKit-style viseme index the renderer consumes:
#
#   0  closed / neutral (silence, alveolar & velar stops)
#   1  aa   (open jaw:  ɑ æ ʌ ɐ …)
#   2  oh   (rounded:   ɔ ɒ o …)
#   3  ou   (narrow:    u ʊ w …)
#   4  ee   (spread:    i e ɜ ə ɚ ɝ …)
#   5  ih   (narrow:    ɪ j f v s z ʃ ʒ θ ð l r ɹ h …)
#
# Consonants that need a distinct mouth shape (f/v/s/z/sh/ch/dh/th)
# collapse onto the narrow `ih` bucket — enough for a believable mouth at
# 20 ms cadence; the renderer's mouth smoothing fills the gaps.
# ---------------------------------------------------------------------------

IPA_TO_VISEME: dict[str, int] = {
    # open (aa)
    "ɑ": 1, "æ": 1, "ʌ": 1, "ɐ": 1, "ɞ": 1, "ɶ": 1,
    # rounded (oh)
    "ɔ": 2, "ɒ": 2, "o": 2, "ø": 2, "œ": 2, "ɵ": 2,
    # narrow rounded (ou)
    "u": 3, "ʊ": 3, "ʉ": 3, "w": 3, "ʍ": 3,
    # spread (ee)
    "i": 4, "e": 4, "ɜ": 4, "ə": 4, "ɚ": 4, "ɝ": 4, "ɛ": 4, "ɘ": 4, "ɪ̈": 4,
    # narrow (ih) + consonant buckets
    "ɪ": 5, "j": 5, "f": 5, "v": 5, "s": 5, "z": 5, "ʃ": 5, "ʒ": 5,
    "θ": 5, "ð": 5, "tʃ": 5, "dʒ": 5, "l": 5, "r": 5, "ɹ": 5, "h": 5,
}

_VISEME_FRAME_HZ = 480  # 20 ms @ 24 kHz

# ARKit viseme → the mouth key on the VRM expression map.
VISEME_TO_MOUTH_KEY: list[str] = [
    "neutral", "mouth_aa", "mouth_oh", "mouth_ou", "mouth_ee", "mouth_ih",
]


def _viseme_timeline(
    phonemes: str, total_samples: int, chunk_offset: int, chunk_samples: int
) -> list[int]:
    """Viseme index per ~20 ms frame for a chunk of `chunk_samples`.

    `phonemes` is the sentence's full IPA string. Sample `s` (0..total)
    is mapped to phoneme `int(s * P / total)` — a linear alignment that is
    approximate (Kokoro trims batch silence) but far better than amplitude
    faking, and it keeps the renderer in sync with the audio.
    """
    chars = list(phonemes)
    n_chars = len(chars)
    frame_hz = _VISEME_FRAME_HZ
    n_frames = max(
        1,
        (chunk_offset + chunk_samples + frame_hz - 1) // frame_hz
        - chunk_offset // frame_hz,
    )
    out: list[int] = []
    start = chunk_offset // frame_hz
    for f in range(start, start + n_frames):
        if n_chars == 0:
            out.append(0)
            continue
        sample_centre = (f * _VISEME_FRAME_HZ + _VISEME_FRAME_HZ // 2) - chunk_offset
        idx = min(n_chars - 1, max(0, int(sample_centre * n_chars / max(1, total_samples))))
        out.append(IPA_TO_VISEME.get(chars[idx], 0))
    return out


# ---------------------------------------------------------------------------
# Service interface
# ---------------------------------------------------------------------------


@runtime_checkable
class TtsService(Protocol):
    """Synchronous interface the orchestrator drives.

    `TtsService` is *not* an asyncio protocol — Kokoro is CPU-bound
    and runs in a thread. The orchestrator wraps each call in
    `asyncio.to_thread` so the brain's event loop never blocks.
    """

    name: str

    def is_ready(self) -> bool: ...
    def list_voices(self) -> list[str]: ...
    def synthesize(self, text: str, *, voice: str, speed: float) -> TtsSynthesis: ...


@dataclass
class TtsFrame:
    """One frame of synthesized audio at the service's native rate."""

    samples: list[float]      # mono Float32
    sample_rate_hz: int
    phoneme_ids: list[int] = field(default_factory=list)
    # Phase 5.5: one ARKit viseme index per ~20 ms of `samples`,
    # computed from the phoneme stream. Drives real lip sync.
    visemes: list[int] = field(default_factory=list)
    flush: bool = False      # True on the last frame of a sentence


@dataclass
class TtsSynthesis:
    """Result of one TtsService.synthesize() call. Iterates frames."""

    frames: list[TtsFrame] = field(default_factory=list)

    def __iter__(self) -> Iterator[TtsFrame]:
        return iter(self.frames)


# ---------------------------------------------------------------------------
# Stub service — used by tests, CI, and any env where the model isn't
# downloaded yet. Synthesises a 1-second 24 kHz tone at a configurable
# frequency so the audio path is exercised end-to-end without the
# model weights.
# ---------------------------------------------------------------------------


class StubTtsService:
    name = "StubTtsService"

    def __init__(self) -> None:
        self._loaded = True

    def is_ready(self) -> bool:
        return self._loaded

    def list_voices(self) -> list[str]:
        return ["af_heart", "am_adam", "bf_emma"]

    def synthesize(
        self, text: str, *, voice: str, speed: float,
    ) -> TtsSynthesis:
        import math

        sample_rate = 24_000
        n_samples = int(sample_rate * 0.5)  # 500 ms tone
        # 220 Hz * word_count * speed — distinct tones per utterance so
        # tests can confirm we synthesised *something* without a real model.
        freq = 220.0 * max(1, text.count(" ")) * float(speed)
        samples = [
            0.2 * math.sin(2.0 * math.pi * freq * (i / sample_rate))
            for i in range(n_samples)
        ]
        return TtsSynthesis(
            frames=[TtsFrame(samples=samples, sample_rate_hz=sample_rate, flush=True)]
        )


# ---------------------------------------------------------------------------
# Kokoro 82M service — production
# ---------------------------------------------------------------------------


class KokoroTtsService:
    name = "KokoroTtsService"
    DEFAULT_MODEL = "kokoro-v1.0.onnx"
    DEFAULT_VOICES = "voices-v1.0.bin"

    def __init__(
        self,
        *,
        model_path: str | None = None,
        voices_path: str | None = None,
        default_voice: str = "af_heart",
    ) -> None:
        # Model path resolution order:
        #   1. explicit `model_path` / `voices_path` constructor arg
        #   2. `KOKORO_MODEL_DIR` env var (overrides default)
        #   3. `MODELS_DIR` (ASSISTANT_HOME-aware)
        #   4. `MODELS_DIR_MACOS` (~/Library/Application Support/assistant/models
        #      — the canonical macOS location the installer downloads to).
        #   5. fall back to MODELS_DIR so the error message is stable.
        env_model_dir = os.environ.get("KOKORO_MODEL_DIR")
        base = _resolve_model_dir(env_model_dir)
        self._model_path = model_path or str(base / self.DEFAULT_MODEL)
        self._voices_path = voices_path or str(base / self.DEFAULT_VOICES)
        self._default_voice = default_voice
        self._kokoro: object | None = None
        self._loaded = False

    def is_ready(self) -> bool:
        return self._loaded and self._kokoro is not None

    def list_voices(self) -> list[str]:
        if not self.is_ready():
            return []
        return list(self._kokoro.get_voices())  # type: ignore[union-attr]

    def _ensure_loaded(self) -> None:
        if self._kokoro is not None:
            return
        if not (os.path.exists(self._model_path) and os.path.exists(self._voices_path)):
            raise FileNotFoundError(
                f"Kokoro model not found at {self._model_path} or "
                f"{self._voices_path}; download via `installer/model-download.sh`."
            )
        # Local import: keep the rest of the brain import-clean when Kokoro
        # isn't installed.
        kokoro_cls = importlib.import_module("kokoro_onnx").Kokoro
        self._kokoro = kokoro_cls(
            model_path=self._model_path,
            voices_path=self._voices_path,
        )
        self._loaded = True
        log.info(
            "assistant.tts.kokoro_loaded",
            model=self._model_path,
            voices=self._voices_path,
        )

    def _phonemize(self, text: str) -> str:
        """IPA phoneme string for `text` (Kokoro's tokenizer)."""
        self._ensure_loaded()
        return self._kokoro.tokenizer.phonemize(text, "en-us")  # type: ignore[union-attr]

    def synthesize(
        self, text: str, *, voice: str, speed: float,
    ) -> TtsSynthesis:
        self._ensure_loaded()
        # Kokoro's `create_stream` returns an async generator of
        # (samples, sample_rate) tuples. We materialise to a list here so
        # the caller's `TtsSynthesis` is a regular iterable; the
        # orchestrator wraps the whole call in `asyncio.to_thread` so
        # the event loop isn't blocked.
        import asyncio as _asyncio

        async def _drive() -> list[TtsFrame]:
            out: list[TtsFrame] = []
            sample_rate = 24_000
            voice_emb = self._kokoro.get_voice_style(voice or self._default_voice)  # type: ignore[union-attr]
            async for samples, sr in self._kokoro.create_stream(  # type: ignore[union-attr]
                text,
                voice_emb,
                speed=speed,
                lang="en-us",
            ):
                out.append(
                    TtsFrame(
                        samples=samples.tolist() if hasattr(samples, "tolist") else list(samples),
                        sample_rate_hz=int(sr) if sr else sample_rate,
                        flush=False,
                    )
                )
            if out:
                out[-1] = TtsFrame(
                    samples=out[-1].samples,
                    sample_rate_hz=out[-1].sample_rate_hz,
                    flush=True,
                )
            # Phase 5.5: attach the per-~20 ms viseme timeline. We know
            # the total sample count now, so we can align phonemes across
            # the whole sentence and slice per chunk.
            phonemes = self._phonemize(text)
            total = sum(len(f.samples) for f in out)
            offset = 0
            for frame in out:
                frame.visemes = _viseme_timeline(
                    phonemes, total, offset, len(frame.samples)
                )
                offset += len(frame.samples)
            return out

        # Always drive our own event loop. If we're already inside a
        # running loop (e.g. asyncio.to_thread from the orchestrator),
        # `asyncio.run` would raise — we use a private loop instead.
        try:
            _asyncio.get_running_loop()
            in_loop = True
        except RuntimeError:
            in_loop = False

        if in_loop:
            loop = _asyncio.new_event_loop()
            try:
                frames = loop.run_until_complete(_drive())
            finally:
                loop.close()
        else:
            frames = _asyncio.run(_drive())
        return TtsSynthesis(frames=frames)


# ---------------------------------------------------------------------------
# TtsDispatcher — bridges TtsService results to the publisher bus
# ---------------------------------------------------------------------------


class TtsDispatcher:
    """Consumes a `TtsSynthesis` and emits `TtsStart` / `TtsAudio` / `TtsEnd`
    events on the publisher fan-out.

    The shell HUD and the audio bridge both subscribe to the same
    publisher, so a single synthesis run produces the audio playback
    on the bridge and the visual transcript update on the shell in
    lockstep.
    """

    def __init__(
        self,
        *,
        publisher: object,
        voice: str = "af_heart",
        speed: float = 1.0,
        generation_id_factory=lambda: int(time.time() * 1_000_000),
    ) -> None:
        self._publisher = publisher
        self._voice = voice
        self._speed = speed
        self._gen = generation_id_factory
        self._cancelled = False

    def cancel(self) -> None:
        """Called on barge-in. Subsequent frames are dropped."""
        self._cancelled = True

    async def publish(self, run_id: str, synthesis: TtsSynthesis) -> None:
        """Publish the run as a sequence of TtsStart + N×TtsAudio + TtsEnd.

        Even when cancelled, we still emit TtsStart + TtsEnd(cancelled=True)
        so consumers can detect barge-in. We just drop the audio frames
        themselves.

        An empty `synthesis` (zero frames) emits nothing — the calling
        turn produced no TTS-able text.
        """
        if not synthesis.frames:
            return
        generation_id = self._gen()
        sample_rate = synthesis.frames[0].sample_rate_hz

        # Loudness-normalize the whole sentence (one gain for all frames)
        # so the output is broadcast-loud and consistent between turns.
        from assistant.tts.dsp import normalize_synthesis

        frames = normalize_synthesis(synthesis.frames)

        # TtsStart
        await self._publisher.publish(Message(root=TtsStart(
            id=run_id,
            type="tts_start",
            voice=self._voice,
            sample_rate_hz=sample_rate,
            generation_id=generation_id,
        )))

        if not self._cancelled:
            # TtsAudio per frame
            for frame in frames:
                samples_b64 = _b64_from_float32(frame.samples)
                await self._publisher.publish(Message(root=TtsAudio(
                    id=str(uuid.uuid4().hex),
                    type="tts_audio",
                    generation_id=generation_id,
                    sample_rate_hz=frame.sample_rate_hz,
                    samples_b64=samples_b64,
                    flush=frame.flush,
                )))
        else:
            log.info("assistant.tts.dispatcher.cancelled", run_id=run_id)

        # TtsEnd
        await self._publisher.publish(Message(root=TtsEnd(
            id=str(uuid.uuid4().hex),
            type="tts_end",
            generation_id=generation_id,
            cancelled=self._cancelled,
        )))


def _b64_from_float32(samples: list[float]) -> str:
    """Pack a list of floats into base64-encoded little-endian Float32.

    Loudness normalization + true-peak limiting happens upstream on the
    whole sentence (see `assistant.tts.dsp.normalize_synthesis`), so this
    function is a pure bit-exact packer.
    """
    import struct

    raw = b"".join(struct.pack("<f", float(s)) for s in samples)
    return base64.b64encode(raw).decode("ascii")


def _resolve_model_dir(env_model_dir: str | None) -> Path:
    """Find the directory containing the Kokoro model files.

    Checks the env override first, then the two known data locations
    (ASSISTANT_HOME + macOS Application Support). Returns the first that
    actually contains the model; falls back to MODELS_DIR so error
    messages stay stable.
    """
    if env_model_dir:
        return Path(env_model_dir)
    for candidate in (MODELS_DIR, MODELS_DIR_MACOS):
        if (candidate / KokoroTtsService.DEFAULT_MODEL).exists():
            return candidate
    return MODELS_DIR


# ---------------------------------------------------------------------------
# StreamingTtsRunner — turns sentence-by-sentence synthesis into a single
# continuous IPC audio stream.
#
# Phase 5.5 streaming contract: ONE TtsStart when the first audio frame of
# the turn is ready, then TtsAudio chunks flowing as sentences finish
# synthesising (no gaps), then ONE TtsEnd. This lets the avatar begin
# speaking before the model finishes generating, while keeping the shell's
# "one session per turn" invariant intact.
# ---------------------------------------------------------------------------


class StreamingTtsRunner:
    """Synthesize sentences as they arrive and publish them continuously.

    Usage::

        runner = StreamingTtsRunner(publisher=publisher, tts_service=svc)
        await runner.start()
        runner.enqueue_sentence("Hello there.")
        runner.enqueue_sentence("How are you?")
        await runner.flush()          # drains remaining sentences
        # or, on barge-in:
        await runner.cancel()         # drops queue, emits TtsEnd(cancelled=True)
    """

    def __init__(
        self,
        *,
        publisher: object,
        tts_service: TtsService | None = None,
        voice: str = "af_heart",
        speed: float = 1.0,
        generation_id_factory=lambda: int(time.time() * 1_000_000),
    ) -> None:
        self._publisher = publisher
        self._voice = voice
        self._speed = speed
        self._gen = generation_id_factory
        self._tts_service: TtsService | None = tts_service
        self._queue: asyncio.Queue[str | None] = asyncio.Queue()
        self._worker: asyncio.Task[None] | None = None
        self._cancelled = False
        self._started = False
        self._run_id = ""
        self._generation_id = 0

    @property
    def is_active(self) -> bool:
        return self._worker is not None and not self._worker.done()

    def start(self) -> None:
        """Spawn the synthesis worker. Idempotent."""
        if self._worker is not None and not self._worker.done():
            return
        self._cancelled = False
        self._run_id = str(uuid.uuid4().hex)
        self._generation_id = self._gen()
        self._worker = asyncio.create_task(self._run())
        self._started = True

    def enqueue_sentence(self, text: str) -> None:
        """Queue a sentence for synthesis. No-op after cancel()."""
        text = (text or "").strip()
        if not text or self._cancelled or self._worker is None:
            return
        self._queue.put_nowait(text)

    async def flush(self) -> None:
        """Signal end-of-turn and await the worker's completion.

        The worker synthesises every queued sentence, then emits the final
        TtsEnd. No-op if nothing was ever started or the runner was
        cancelled.
        """
        if self._worker is None or self._worker.done():
            return
        self._queue.put_nowait(None)
        try:
            await self._worker
        except asyncio.CancelledError:  # pragma: no cover
            pass
        self._worker = None

    async def cancel(self) -> None:
        """Drop the queue + stop synthesis and emit TtsEnd(cancelled=True).

        Idempotent. Used on barge-in so no queued audio ever plays after
        the user interrupts.
        """
        if self._cancelled:
            return
        self._cancelled = True
        # Drain the queue (drop every queued sentence).
        while True:
            try:
                self._queue.get_nowait()
            except asyncio.QueueEmpty:
                break
        if self._worker is not None and not self._worker.done():
            self._worker.cancel()
            try:
                await self._worker
            except (asyncio.CancelledError, Exception):  # noqa: BLE001, S110
                pass
        self._worker = None
        await self._emit_end(cancelled=True)

    # ------------------------------------------------------------------

    async def _run(self) -> None:
        """Consume sentences, synthesise each in a thread, publish frames."""
        started_session = False
        try:
            while True:
                sentence = await self._queue.get()
                if sentence is None or self._cancelled:
                    break
                try:
                    synthesis = await asyncio.to_thread(
                        self._synthesize_sentence, sentence
                    )
                except FileNotFoundError:
                    # Kokoro not installed — fall back to the stub for the
                    # rest of the pipeline (tests + envs without models).
                    self._tts_service = StubTtsService()
                    synthesis = await asyncio.to_thread(
                        self._synthesize_sentence, sentence
                    )
                except Exception as exc:  # noqa: BLE001
                    log.warning(
                        "assistant.tts.stream.sentence_failed",
                        error=str(exc),
                    )
                    continue
                if self._cancelled or not synthesis.frames:
                    continue
                if not started_session:
                    await self._emit_start(
                        sample_rate=synthesis.frames[0].sample_rate_hz
                    )
                    started_session = True
                await self._publish_frames(synthesis)
        except asyncio.CancelledError:
            # Barge-in: do not emit anything further (the caller already
            # published TtsEnd(cancelled=True) via cancel()).
            return
        finally:
            if started_session and not self._cancelled:
                await self._emit_end(cancelled=False)

    def _synthesize_sentence(self, text: str) -> TtsSynthesis:
        service = self._tts_service
        if service is None:
            raise RuntimeError("StreamingTtsRunner has no TTS service")
        return service.synthesize(
            text, voice=self._voice, speed=self._speed
        )

    async def _emit_start(self, sample_rate: int) -> None:
        await self._publisher.publish(Message(root=TtsStart(
            id=self._run_id,
            type="tts_start",
            voice=self._voice,
            sample_rate_hz=sample_rate,
            generation_id=self._generation_id,
        )))

    async def _publish_frames(self, synthesis: TtsSynthesis) -> None:
        from assistant.tts.dsp import normalize_synthesis

        frames = normalize_synthesis(synthesis.frames)
        n = len(frames)
        for i, frame in enumerate(frames):
            if self._cancelled:
                return
            await self._publisher.publish(Message(root=TtsAudio(
                id=str(uuid.uuid4().hex),
                type="tts_audio",
                generation_id=self._generation_id,
                sample_rate_hz=frame.sample_rate_hz,
                samples_b64=_b64_from_float32(frame.samples),
                flush=frame.flush or (i == n - 1),
                visemes=list(frame.visemes),
            )))

    async def _emit_end(self, cancelled: bool) -> None:
        await self._publisher.publish(Message(root=TtsEnd(
            id=str(uuid.uuid4().hex),
            type="tts_end",
            generation_id=self._generation_id,
            cancelled=cancelled,
        )))
