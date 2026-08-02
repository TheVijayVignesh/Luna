import Foundation

/// Wake-word matcher. Phase 1 uses a heuristic text-matcher on WhisperKit
/// partial transcripts rather than openWakeWord ONNX directly: the small
/// WhisperKit model is already loaded for STT, and the matcher piggy-backs
/// off the same partial stream. This adds zero extra model downloads and
/// keeps wake-word latency within budget.
///
/// To swap in true openWakeWord ONNX for better battery:
///   1. Convert `openWakeWord` ONNX → Core ML via `coremltools` (offline build step)
///   2. Bundle the resulting `.mlmodel` in the Assistant model directory
///   3. Replace `matchPartial(_:)` below with a VNCoreMLRequest-based
///      streaming classifier that emits a `match` event.
///
/// This deviation is documented in `docs/DECISIONS.md` as ADR-017.
public final class WakeWordMatcher: @unchecked Sendable {

    public let phrases: [String]

    public init(phrases: [String]) {
        self.phrases = phrases
    }

    /// Feed a WhisperKit partial transcript. Returns the matched phrase if
    /// the transcript plausibly begins with a wake word.
    ///
    /// The tiny WhisperKit model renders the wake phrase loosely ("hey
    /// assistant" often comes back as "here assistant", "he assistant",
    /// "assistant", or "here's a assistant"). We therefore match:
    ///   * an exact leading phrase ("hey assistant what's …"), or
    ///   * the phrase (or its core word, e.g. "assistant") within the first
    ///     few words — including fuzzy "assist*" variants.
    public func matchPartial(_ partial: String) -> String? {
        let lower = partial.lowercased().trimmingCharacters(in: .whitespacesAndNewlines)
        guard !lower.isEmpty else { return nil }
        for phrase in phrases {
            if lower.hasPrefix(phrase) { return phrase }
            let core = phrase.split(separator: " ").last.map(String.init) ?? phrase
            let headWords = lower.split(separator: " ").prefix(4)
            let head = headWords.joined(separator: " ")
            if head.contains(phrase) { return phrase }
            for w in headWords {
                let wl = String(w)
                // Core word ("assistant") or a clear "assist*" variant. The
                // word must be ≥ 4 chars to avoid "a" matching "assistant"
                // via prefix.
                if wl.count >= 4, (wl == core || wl.hasPrefix(core) || wl.contains("assist")) {
                    return phrase
                }
            }
        }
        return nil
    }
}
