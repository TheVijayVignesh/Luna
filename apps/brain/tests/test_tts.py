"""TTS service + dispatcher tests."""

from __future__ import annotations

import asyncio
import base64
import math
import struct
import uuid

import pytest

from assistant.brain.types import (
    Message,
    TtsAudio,
    TtsEnd,
    TtsStart,
)
from assistant.tts import (
    KokoroTtsService,
    StubTtsService,
    TtsDispatcher,
    TtsFrame,
    TtsSynthesis,
)


# -- service -------------------------------------------------------------


def test_stub_tts_service_produces_24khz_audio():
    svc = StubTtsService()
    assert svc.is_ready()
    assert "af_heart" in svc.list_voices()

    synth = svc.synthesize("hello world", voice="af_heart", speed=1.0)
    assert len(synth.frames) == 1
    frame = synth.frames[0]
    assert frame.sample_rate_hz == 24_000
    assert frame.flush is True
    # 500 ms tone → 12_000 samples.
    assert len(frame.samples) == 12_000


def test_stub_tts_frequency_reflects_speed():
    """Stub tone frequency scales with speed — gives tests a way to
    confirm the synthesis call actually ran with the requested
    parameters (without inspecting the implementation)."""
    svc = StubTtsService()
    synth_slow = svc.synthesize("hello", voice="af_heart", speed=1.0)
    synth_fast = svc.synthesize("hello", voice="af_heart", speed=2.0)
    s_slow = synth_slow.frames[0].samples
    s_fast = synth_fast.frames[0].samples
    # The fundamental frequency should differ. Find the position of the
    # maximum absolute value — at speed 1.0 the period is 24000/220
    # ≈ 109 samples; at speed 2.0 the period is 24000/440 ≈ 55
    # samples. So a peak that is at index 109 in `s_slow` should be
    # at index ~55 in `s_fast`.
    def first_peak(s):
        # The samples start at 0 and go up; find the first sample whose
        # neighbours are both lower (simple local-max).
        for i in range(1, len(s) - 1):
            if s[i] > s[i - 1] and s[i] > s[i + 1]:
                return i
        return -1
    p_slow = first_peak(s_slow)
    p_fast = first_peak(s_fast)
    assert p_slow > 0 and p_fast > 0
    # At higher speed the peak occurs earlier. We allow a generous
    # tolerance because of how the discrete-sample sine resolves.
    assert p_fast < p_slow


def test_kokoro_service_raises_clear_error_when_model_missing(tmp_path):
    """The Kokoro service must not silently fall back to silence — if the
    user hasn't downloaded the model, they should see a clear
    FileNotFoundError with the expected paths."""
    svc = KokoroTtsService(
        model_path=str(tmp_path / "missing_model.onnx"),
        voices_path=str(tmp_path / "missing_voices.bin"),
    )
    with pytest.raises(FileNotFoundError) as exc_info:
        svc.synthesize("hello", voice="af_heart", speed=1.0)
    assert "Kokoro model not found" in str(exc_info.value)


# -- dispatcher ----------------------------------------------------------


class _CapturingPublisher:
    def __init__(self) -> None:
        self.events: list[Message] = []

    async def publish(self, message: Message) -> None:
        self.events.append(message)


def _decode_pcm(samples_b64: str) -> list[float]:
    raw = base64.b64decode(samples_b64)
    return list(struct.unpack(f"<{len(raw) // 4}f", raw))


@pytest.mark.asyncio
async def test_dispatcher_publishes_tts_start_audio_end():
    """The dispatcher emits one TtsStart, N×TtsAudio, one TtsEnd,
    in order, with matching generation_id and a flush flag on the
    final TtsAudio frame."""
    pub = _CapturingPublisher()
    dispatcher = TtsDispatcher(publisher=pub, voice="af_heart", speed=1.0)
    synthesis = TtsSynthesis(frames=[
        TtsFrame(samples=[0.1] * 4800, sample_rate_hz=24_000, flush=False),
        TtsFrame(samples=[0.2] * 4800, sample_rate_hz=24_000, flush=True),
    ])

    await dispatcher.publish(run_id="run-1", synthesis=synthesis)

    types = [m.root.type for m in pub.events]
    assert types == ["tts_start", "tts_audio", "tts_audio", "tts_end"]
    start: TtsStart = pub.events[0].root
    audio1: TtsAudio = pub.events[1].root
    audio2: TtsAudio = pub.events[2].root
    end: TtsEnd = pub.events[3].root

    assert start.voice == "af_heart"
    assert start.sample_rate_hz == 24_000
    assert start.generation_id == end.generation_id
    assert audio1.generation_id == start.generation_id
    assert audio1.flush is False
    assert audio2.flush is True
    assert end.cancelled is False
    # PCM round-trip. The dispatcher loudness-normalizes the whole
    # sentence before packing, so the frame boundaries and sample counts
    # are preserved.
    decoded1 = _decode_pcm(audio1.samples_b64)
    decoded2 = _decode_pcm(audio2.samples_b64)
    assert len(decoded1) == 4800
    assert len(decoded2) == 4800


@pytest.mark.asyncio
async def test_dispatcher_emits_no_events_for_empty_synthesis():
    pub = _CapturingPublisher()
    dispatcher = TtsDispatcher(publisher=pub)
    await dispatcher.publish(run_id="run-empty", synthesis=TtsSynthesis(frames=[]))
    assert pub.events == []


@pytest.mark.asyncio
async def test_dispatcher_cancel_drops_subsequent_frames():
    pub = _CapturingPublisher()
    dispatcher = TtsDispatcher(publisher=pub)
    synthesis = TtsSynthesis(frames=[
        TtsFrame(samples=[0.1] * 1000, sample_rate_hz=24_000, flush=False),
        TtsFrame(samples=[0.2] * 1000, sample_rate_hz=24_000, flush=True),
    ])
    task = asyncio.create_task(
        dispatcher.publish(run_id="run-cancel", synthesis=synthesis)
    )
    # Cancel before publish runs.
    dispatcher.cancel()
    await task
    # TtsStart is still emitted (we set cancelled=True AFTER). TtsEnd
    # reports cancelled=True. TtsAudio frames are dropped.
    types = [m.root.type for m in pub.events]
    assert "tts_audio" not in types
    assert types[0] == "tts_start"
    assert types[-1] == "tts_end"
    assert pub.events[-1].root.cancelled is True


# -- output level ---------------------------------------------------------


@pytest.mark.asyncio
async def test_dispatcher_boosts_quiet_kokoro_output():
    """The dispatcher loudness-normalizes the raw TTS samples to a
    broadcast target. Kokoro's raw output is ~-22 LUFS / -7 dBFS peak —
    barely audible unmodified; after normalization it should sit at the
    ~-14 LUFS target with true peaks capped just below full scale.
    Regression for "TTS output is not loud enough / distorted". """
    from assistant.tts.dsp import measure_lufs

    pub = _CapturingPublisher()
    dispatcher = TtsDispatcher(publisher=pub, voice="af_heart", speed=1.0)
    # Simulate Kokoro's typical quiet speech-like level: a sine peaking
    # ~0.5 (RMS ~-22 dBFS).
    import math

    quiet = [0.35 * math.sin(2.0 * math.pi * 220.0 * (i / 24_000))
             for i in range(19_200)]
    synthesis = TtsSynthesis(frames=[
        TtsFrame(samples=quiet, sample_rate_hz=24_000, flush=True),
    ])

    await dispatcher.publish(run_id="run-loud", synthesis=synthesis)

    audio = pub.events[1].root
    decoded = _decode_pcm(audio.samples_b64)
    # Loud: integrated loudness near the -14 LUFS target.
    assert measure_lufs(decoded, 24_000) >= -16.0
    # Clean: no true peak anywhere near full-scale clipping.
    assert max(abs(s) for s in decoded) <= 0.92


@pytest.mark.asyncio
async def test_dispatcher_does_not_amplify_near_silence():
    """Near-silent frames (peak below the noise floor) pass through at
    unity gain — we never boost background noise into audibility."""
    pub = _CapturingPublisher()
    dispatcher = TtsDispatcher(publisher=pub)
    silent = [1e-6] * 1000
    synthesis = TtsSynthesis(frames=[
        TtsFrame(samples=silent, sample_rate_hz=24_000, flush=True),
    ])

    await dispatcher.publish(run_id="run-silent", synthesis=synthesis)

    audio = pub.events[1].root
    decoded = _decode_pcm(audio.samples_b64)
    assert max(abs(s) for s in decoded) < 1e-3
