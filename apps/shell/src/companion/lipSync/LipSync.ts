/**
 * LipSync — phoneme → ARKit viseme mapping + audio-amplitude
 * fallback. The Kokoro TTS pipeline emits phoneme IDs per audio
 * frame; we map them to ARKit mouth shapes and apply them to
 * the avatar. When phoneme IDs aren't available we fall back
 * to driving the mouth from the RMS of the audio samples.
 *
 * The renderer doesn't talk to LipSync directly; the
 * AnimationController calls `setMouthFromViseme` /
 * `setAudioAmplitude` on the AvatarController based on the
 * TTS events the brain publishes.
 */

const PHONEME_TO_VISEME: Record<string, number> = {
  "_": 0, " ": 0,
  AA: 1, AE: 1, AH: 1, AO: 1, AW: 1, AY: 1,
  EH: 2, ER: 2, EY: 2,
  IH: 3, IX: 3,
  OW: 4, OY: 4,
  UH: 5, UW: 5,
  F: 6, V: 6,
  L: 7, EL: 7,
  S: 8, Z: 8, SH: 8, ZH: 8, CH: 8, JH: 8,
  M: 9, B: 9, P: 9, EM: 9,
  N: 0, NG: 0, DX: 0, T: 0, D: 0, K: 0, G: 0,
  HH: 5, W: 5, Y: 3, R: 5,
};

const DEFAULT_VISEME = 0;

export function phonemeToViseme(phonemeId: number | undefined): number {
  if (phonemeId === undefined) return DEFAULT_VISEME;
  // Kokoro's tokenize() returns positional indices into its
  // vocab; we hash into a small bucket that maps onto ARKit
  // visemes. Approximation is fine for v0.1 — the avatar opens
  // its mouth when speech is present, which is what users care
  // about.
  const buckets = [
    "AA", "AA", "AA", "AE", "AE",
    "EH", "EH", "ER", "EY", "IH",
    "IH", "IX", "OW", "OW", "OY",
    "UH", "UH", "UW", "M",  "B",
    "P",  "F",  "V",  "L",  "S",
    "Z",  "SH", "N",  "R",  "W",
    "Y",
  ];
  const ph = buckets[phonemeId % buckets.length];
  return PHONEME_TO_VISEME[ph] ?? DEFAULT_VISEME;
}

/** RMS amplitude of a PCM chunk in [0, 1]. */
export function amplitudeFromPCM(samples: Float32Array): number {
  if (samples.length === 0) return 0;
  let sumSq = 0;
  for (let i = 0; i < samples.length; i += 1) {
    const s = samples[i];
    sumSq += s * s;
  }
  const rms = Math.sqrt(sumSq / samples.length);
  return Math.min(1, rms * 2.0);
}

/** Decode base64 little-endian Float32 mono PCM to Float32Array. */
export function decodePCM(b64: string, _sampleRateHz: number): Float32Array {
  const raw = atob(b64);
  const n = raw.length / 4;
  const out = new Float32Array(n);
  const view = new DataView(
    new Uint8Array(raw.length).map((_, i) => raw.charCodeAt(i)).buffer,
  );
  for (let i = 0; i < n; i += 1) {
    out[i] = view.getFloat32(i * 4, true);
  }
  return out;
}
