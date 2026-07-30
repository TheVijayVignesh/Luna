"""Tests for `assistant.tts.dsp` — loudness normalization + true-peak limiting.

These test the DSP in isolation with synthetic signals so the loudness,
distortion and ceiling behaviour are verified deterministically (no model
download needed).
"""

from __future__ import annotations

import math

import numpy as np
import pytest

from assistant.tts.dsp import (
    CEILING_DB,
    TARGET_LUFS,
    loudness_normalize,
    measure_lufs,
    normalize_synthesis,
)
from assistant.tts.service import TtsFrame


def _sine(freq: float, dur_s: float, amp: float, sr: int = 24_000) -> list[float]:
    n = int(sr * dur_s)
    t = np.arange(n) / sr
    return list((amp * np.sin(2 * math.pi * freq * t)).astype(np.float64))


def _thd(x: list[float], sr: int = 24_000, f0: float = 440.0) -> float:
    data = np.asarray(x, dtype=np.float64)
    win = np.hanning(len(data))
    spec = np.abs(np.fft.rfft(data * win))
    f = np.fft.rfftfreq(len(data), 1 / sr)

    def band(fq: float) -> float:
        return float(np.sum(spec[(f >= fq * 0.9) & (f <= fq * 1.1)]))

    sig = band(f0)
    harm = sum(band(f0 * k) for k in range(2, 10))
    return harm / sig if sig else 0.0


def test_loudness_normalize_reaches_target():
    """A quiet signal is boosted to the ~-14 LUFS broadcast target."""
    x = _sine(440, 2.0, 0.1)
    assert measure_lufs(x, 24_000) < -16.0
    out = loudness_normalize(x, 24_000)
    assert measure_lufs(out, 24_000) >= -16.0
    assert measure_lufs(out, 24_000) <= -12.0


def test_true_peak_capped_below_full_scale():
    """After normalization no true peak reaches full scale (no clipping)."""
    x = _sine(440, 2.0, 0.5)
    out = loudness_normalize(x, 24_000)
    peak = max(abs(s) for s in out)
    assert peak <= 10 ** (CEILING_DB / 20) + 1e-3
    assert peak < 0.92


def test_loudness_normalize_introduces_no_harmonic_distortion():
    """A pure sine stays a pure sine — THD must be ~0 (linear processing).
    Regression for the old gain-32x tanh/knee DSP which produced 75% THD."""
    x = _sine(440, 2.0, 0.3)
    out = loudness_normalize(x, 24_000)
    assert _thd(out) < 0.002  # < 0.2% THD


def test_consistent_loudness_across_utterances():
    """Quiet and loud inputs both converge on the same target loudness —
    the assistant sounds consistent between utterances."""
    quiet = _sine(440, 2.0, 0.05)
    loud = _sine(440, 2.0, 0.6)
    q = measure_lufs(loudness_normalize(quiet, 24_000), 24_000)
    l = measure_lufs(loudness_normalize(loud, 24_000), 24_000)
    assert abs(q - l) < 2.0


def test_short_buffer_padded_for_measurement():
    """Sub-400ms buffers (shorter than pyloudnorm's block) don't crash;
    they're padded with silence for the measurement."""
    x = _sine(440, 0.1, 0.2)
    out = loudness_normalize(x, 24_000)
    assert len(out) == len(x)
    assert max(abs(s) for s in out) <= 0.92


def test_near_silence_passes_through():
    """Near-silent input (below the noise floor) is not amplified."""
    silent = [1e-6] * 1000
    out = loudness_normalize(silent, 24_000)
    assert max(abs(s) for s in out) < 1e-3


def test_empty_input():
    assert loudness_normalize([], 24_000) == []


def test_normalize_synthesis_preserves_frame_shape():
    """Re-slicing preserves frame boundaries, visemes, flush and phonemes."""
    f1 = TtsFrame(samples=_sine(440, 0.2, 0.2), sample_rate_hz=24_000,
                  visemes=[1, 2, 3], flush=False)
    f2 = TtsFrame(samples=_sine(550, 0.3, 0.4), sample_rate_hz=24_000,
                  visemes=[4, 5, 6, 7], flush=True)
    out = normalize_synthesis([f1, f2])
    assert len(out) == 2
    assert len(out[0].samples) == len(f1.samples)
    assert len(out[1].samples) == len(f2.samples)
    assert out[0].visemes == f1.visemes
    assert out[1].visemes == f2.visemes
    assert out[0].flush is False
    assert out[1].flush is True
    assert out[0].sample_rate_hz == 24_000
    # Whole-sentence loudness is normalized.
    all_samples = [s for f in out for s in f.samples]
    assert measure_lufs(all_samples, 24_000) >= -16.0


def test_normalize_synthesis_empty():
    assert normalize_synthesis([]) == []
