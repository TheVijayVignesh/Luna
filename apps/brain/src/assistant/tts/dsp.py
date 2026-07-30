"""Loudness normalization + true-peak limiting for the TTS output.

Why this module exists
----------------------
Kokoro's raw synthesis is quiet: measured integrated loudness is ~-22 LUFS
with peaks around -7 dBFS. Played unmodified, the assistant sounds far
quieter than a typical YouTube video / voice assistant (which sit around
-14 LUFS integrated). Naively multiplying samples to fix this either
clips (hard cutoff at ±1.0) or soft-saturates the *whole* signal (tanh /
soft-knee with a high makeup gain pushes ordinary speech past the knee,
creating 70%+ THD). Both are wrong.

The strategy here is the broadcast chain:
  1. Measure integrated loudness (LUFS, ITU-R BS.1770) with pyloudnorm.
  2. Apply a *linear* gain to reach a target loudness (-14 LUFS). A
     single scalar multiply is mathematically transparent — zero added
     distortion.
  3. True-peak limit to a ceiling (-1 dBTP) with a lookahead brick-wall
     limiter that only engages on transient overshoots. Below the
     ceiling the signal passes through untouched (linear), so there is
     no distortion, only the occasional peak shaved by < 1 dB.

The result: loud, clean, broadcast-style speech that is consistent
between utterances (every sentence is normalized to the same target).
"""

from __future__ import annotations

from typing import Any, Protocol

import numpy as np
from scipy import signal as sp_signal  # type: ignore[import-untyped]
from scipy.ndimage import (  # type: ignore[import-untyped]
    maximum_filter1d,
    minimum_filter1d,
)

# Target integrated loudness in LUFS. YouTube / most streaming platforms
# normalise to ~-14 LUFS; a voice assistant at this level is comfortably
# loud without being "hot" or distorted.
TARGET_LUFS = -14.0

# True-peak ceiling in dBFS. Keeping ~1 dB of headroom means the DAC never
# sees full-scale samples (no inter-sample clipping).
CEILING_DB = -1.0


class _NormalizableFrame(Protocol):
    """The minimal TTS-frame surface `normalize_synthesis` relies on."""

    samples: list[float]
    sample_rate_hz: int
    phoneme_ids: list[int]
    visemes: list[int]
    flush: bool


def _lookahead_limiter(
    data: np.ndarray,
    sample_rate: int,
    *,
    ceiling_db: float = CEILING_DB,
    lookahead_s: float = 0.005,
    release_s: float = 0.100,
) -> np.ndarray:
    """Brick-wall lookahead limiter.

    Oversamples 4x to detect true peaks (inter-sample overshoot), computes
    a per-sample gain-reduction curve that is 1.0 below the ceiling and
    dips to shave overshooting peaks, then smooths it with an instant
    attack and slow release. Applying the gain multiplies the *linear*
    signal, so anything below the ceiling is bit-identical and only the
    peaks themselves are reduced — no harmonic distortion.
    """
    ceiling = 10 ** (ceiling_db / 20)
    os_factor = 4
    xos = sp_signal.resample_poly(data, os_factor, 1)
    sr_os = sample_rate * os_factor

    # Peak envelope with a small lookahead so we start reducing gain a few
    # ms before the peak lands.
    lookahead = max(1, int(lookahead_s * sr_os))
    envelope = maximum_filter1d(np.abs(xos), size=lookahead, mode="nearest")

    # Gain reduction: 1.0 below the ceiling, dips only where peaks overshoot.
    gain = np.minimum(1.0, ceiling / (envelope + 1e-9))

    # Release smoothing — the gain can drop instantly (attack) but only
    # recovers slowly, preventing "pumping" on consecutive peaks.
    release = max(1, int(release_s * sr_os))
    gain = minimum_filter1d(gain, size=release, mode="nearest")

    limited = xos * gain
    # Compensate the lookahead delay.
    limited = np.roll(limited, -lookahead // os_factor)
    return sp_signal.resample_poly(limited, 1, os_factor)[: len(data)]


def loudness_normalize(
    samples: list[float],
    sample_rate: int,
    *,
    target_lufs: float = TARGET_LUFS,
    ceiling_db: float = CEILING_DB,
) -> list[float]:
    """Normalize a mono PCM buffer to a broadcast loudness target.

    1. Measure integrated loudness (LUFS).
    2. Apply the exact linear gain needed to reach ``target_lufs``.
    3. True-peak limit to ``ceiling_db`` (only shaves overshoot peaks).

    Near-silent input (nothing above the noise floor) is returned
    unchanged so background noise is never boosted.
    """
    if not samples:
        return samples

    import warnings

    import pyloudnorm as pyln  # type: ignore[import-untyped]

    x = np.asarray(samples, dtype=np.float64)
    peak = np.max(np.abs(x)) if x.size else 0.0
    if peak <= 1e-4:
        return list(x)

    meter = pyln.Meter(sample_rate)
    # pyloudnorm needs >= 400 ms to integrate. For short utterances pad
    # with silence up to one block so measurement works; the gain is
    # still representative of the real speech energy.
    min_samples = int(sample_rate * meter.block_size)
    if x.size < min_samples:
        padded = np.concatenate([x, np.zeros(min_samples - x.size)])
        current = meter.integrated_loudness(padded)
    else:
        current = meter.integrated_loudness(x)
    # Linear gain to reach the target — transparent, no distortion.
    if not np.isfinite(current):
        current = target_lufs
    with warnings.catch_warnings():
        # pyloudnorm warns if the loudness gain temporarily pushes peaks
        # past 1.0; our true-peak limiter below is what keeps them in
        # bounds, so this warning is expected and benign.
        warnings.simplefilter("ignore", (RuntimeWarning, UserWarning))
        normalized = pyln.normalize.loudness(x, current, target_lufs)

    limited = _lookahead_limiter(normalized, sample_rate, ceiling_db=ceiling_db)

    # Re-check true peak; the limiter guarantees we stay under the ceiling,
    # but clamp defensively in case of resampling edge effects.
    tp = np.max(np.abs(limited)) if limited.size else 0.0
    if tp > 10 ** (ceiling_db / 20):
        limited = limited * (10 ** (ceiling_db / 20) / tp)

    return list(limited.astype(np.float32))


def measure_lufs(samples: list[float], sample_rate: int) -> float:
    """Integrated loudness (LUFS) of a mono PCM buffer (diagnostic)."""
    if not samples:
        return -np.inf
    import pyloudnorm as pyln  # type: ignore[import-untyped]

    x = np.asarray(samples, dtype=np.float64)
    meter = pyln.Meter(sample_rate)
    min_samples = int(sample_rate * meter.block_size)
    if x.size < min_samples:
        x = np.concatenate([x, np.zeros(min_samples - x.size)])
    return float(meter.integrated_loudness(x))


def normalize_synthesis(
    frames: list[Any],
    *,
    target_lufs: float = TARGET_LUFS,
    ceiling_db: float = CEILING_DB,
) -> list[Any]:
    """Normalize a whole sentence (a list of TTS frames) to one loudness
    target.

    Loudness must be measured over the *full* utterance, not per frame —
    per-frame normalization would make loud and quiet frames swing
    against each other. We concatenate the frames, measure once, apply
    one gain + limiter, then re-slice back into the original frame
    boundaries (preserving `flush`, `visemes`, sample rate).

    Returns a new list of frames; the input is not mutated. Near-silent
    input is returned unchanged.
    """
    if not frames:
        return frames

    frame_type = type(frames[0])
    sample_rate = int(frames[0].sample_rate_hz)
    boundaries: list[int] = []
    total = 0
    for f in frames:
        total += len(f.samples)
        boundaries.append(total)

    all_samples: list[float] = []
    for f in frames:
        all_samples.extend(f.samples)

    normalized = loudness_normalize(
        all_samples, sample_rate, target_lufs=target_lufs, ceiling_db=ceiling_db
    )

    # Re-slice into the original frame boundaries.
    out: list[Any] = []
    prev = 0
    for i, f in enumerate(frames):
        end = boundaries[i]
        out.append(
            frame_type(
                samples=normalized[prev:end],
                sample_rate_hz=f.sample_rate_hz,
                phoneme_ids=list(f.phoneme_ids),
                visemes=list(f.visemes),
                flush=f.flush,
            )
        )
        prev = end
    return out

