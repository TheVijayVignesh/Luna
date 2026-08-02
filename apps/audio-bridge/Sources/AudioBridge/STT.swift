import Foundation
import WhisperKit

/// Streaming speech-to-text wrapper around WhisperKit (Argmax, MIT).
///
/// WhisperKit downloads models to `~/Library/Caches/org.perspective.WhisperKit/`
/// on first use. Lazy load means the bridge boots even before model download.
///
/// Phase 1 design:
///   * The bridge buffers 16 kHz mono Float32 audio frames.
///   * While the VAD is in `.speech`, every `partialWindowSeconds` (1 s)
///     the bridge transcribes the trailing `partialTailSeconds` (6 s) of
///     audio and emits the result as a `SttPartial` event.
///   * On `VadState.speechEnd` plus 600 ms of silence, the bridge transcribes
///     the entire buffered utterance and emits `SttFinal`.
///   * WakeWord Matcher runs on each `SttPartial` text; a match triggers a
///     `WakeWord` event and arms utterance capture.
public final class STT: @unchecked Sendable {

    public enum Model: String, Sendable {
        case tinyEn = "tiny.en"
        case baseEn = "base.en"
        case smallEn = "small.en"
    }

    public enum LoadState: Sendable, Equatable {
        case notLoaded
        case loading
        case loaded
        case failed(String)
    }

    private let lock = NSLock()
    private var pipe: WhisperKit?
    public private(set) var state: LoadState = .notLoaded

    public let modelName: Model
    public let partialWindowSeconds: Double
    public let partialTailSeconds: Double

    public init(modelName: Model,
                partialWindowSeconds: Double = 1.0,
                partialTailSeconds: Double = 6.0) {
        self.modelName = modelName
        self.partialWindowSeconds = partialWindowSeconds
        self.partialTailSeconds = partialTailSeconds
    }

    /// Idempotent load. Returns true on success; on failure stays in `.failed`.
    public func loadIfNeeded() async -> Bool {
        lock.lock()
        if case .loaded = state {
            lock.unlock()
            return true
        }
        if case .loading = state {
            lock.unlock()
            return false
        }
        state = .loading
        lock.unlock()

        do {
            let p = try await WhisperKit(
                model: modelName.rawValue,
                computeOptions: .init(
                    melCompute: .cpuAndNeuralEngine,
                    audioEncoderCompute: .cpuAndNeuralEngine,
                    textDecoderCompute: .cpuAndNeuralEngine
                ),
                verbose: false
            )
            lock.lock()
            self.pipe = p
            state = .loaded
            lock.unlock()
            return true
        } catch {
            lock.lock()
            state = .failed(String(describing: error))
            lock.unlock()
            return false
        }
    }

    /// Transcribe one mono Float32 buffer at 16 kHz. Returns the trimmed
    /// transcript or "". Logs the outcome (incl. errors) to stderr so a
    /// silent transcription failure is diagnosable.
    public func transcribe(_ samples: [Float]) async throws -> String {
        guard !samples.isEmpty else { return "" }
        if !(await loadIfNeeded()) {
            log("stt: not loaded (state=\(state)); transcribe skipped")
            return ""
        }
        lock.lock()
        let pipe = self.pipe
        lock.unlock()
        guard let pipe else {
            log("stt: pipe is nil")
            return ""
        }

        let results: [TranscriptionResult]
        do {
            results = try await pipe.transcribe(
                audioArray: samples,
                decodeOptions: DecodingOptions(
                    task: .transcribe,
                    language: "en",
                    usePrefillPrompt: true,
                    detectLanguage: false,
                    skipSpecialTokens: true,
                    withoutTimestamps: true
                )
            )
        } catch {
            log("stt: transcribe threw: \(error)")
            return ""
        }
        let joined = results
            .map { $0.text }
            .joined(separator: " ")
            .trimmingCharacters(in: CharacterSet.whitespacesAndNewlines)
        log("stt: transcribe \(samples.count) samples → \(joined.count) chars \(joined.prefix(40))")
        return joined
    }

    private func log(_ msg: String) {
        FileHandle.standardError.write(Data("[\(ISO8601DateFormatter().string(from: Date()))] \(msg)\n".utf8))
    }
}
