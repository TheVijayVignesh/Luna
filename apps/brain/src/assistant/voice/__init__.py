"""Voice subsystem: STT client, TTS, jitter buffers, barge-in orchestrator.

Phase 0 placeholder; Phase 1 implements:
  * voice/orchestrator.py — VAD state, jitter buffers, barge-in
  * voice/stt_client.py — talks to the Swift audio bridge over /tmp/assistant-audio.sock
  * voice/tts.py — Kokoro MLX/ONNX
  * voice/phonemes.py — Kokoro phonemize + durations
  * voice/jitter.py — async ring buffer
"""
