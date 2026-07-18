"""Wake-word detection module."""

from assistant.wake.detector import (
    NullWakeWordDetector,
    OpenWakeWordDetector,
    WakeWordDetector,
    decode_audio_frame,
)

__all__ = [
    "NullWakeWordDetector",
    "OpenWakeWordDetector",
    "WakeWordDetector",
    "decode_audio_frame",
]
