import Foundation
import CoreML

/// Production-quality voice activity detector backed by Silero VAD v6.2.1
/// running via Apple's Core ML framework on the Apple Neural Engine.
///
/// The model is a `.mlmodelc` bundle shipped as a Swift Package resource
/// (`Resources/SileroVAD.mlmodelc/`). Source: Hugging Face
/// `aufklarer/Silero-VAD-v6.2.1-CoreML` (MIT-licensed Core ML port of the
/// upstream `snakers4/silero-vad` ONNX model).
///
/// IO (per `metadata.json`):
///   input  `audio`        — Float16 MultiArray shape `[1, 1, 576]` (16 kHz, 36 ms)
///   input  `h`, `c`      — Float16 MultiArray shape `[1, 1, 128]` (LSTM state)
///   output `probability`  — Float16 MultiArray shape `[1]`
///   output `h_out`, `c_out` — Float16 MultiArray shape `[1, 1, 128]`
///
/// Audio frames from `AudioEngine` arrive at 20 ms (320 samples) each. We
/// accumulate until we have ≥ 576 samples (1.8 frames), slice exactly
/// 576, run inference, keep the remainder buffered for the next call.
public final class SileroVAD: @unchecked Sendable {

    public enum Reason: Sendable, Equatable {
        case modelNotLoaded
        case inferenceFailed(String)
        case ok(probability: Float)
    }

    public static let windowSize: Int = 576  // 36 ms at 16 kHz
    public static let stateSize: Int  = 128  // LSTM cells

    private let model: MLModel?
    private var h: [Float16] = .init(repeating: 0, count: SileroVAD.stateSize)
    private var c: [Float16] = .init(repeating: 0, count: SileroVAD.stateSize)
    private var buffer: [Float] = []

    /// Compile the bundled Core ML model and prepare the input container.
    public init() {
        guard let url = Bundle.module.url(
            forResource: "SileroVAD", withExtension: "mlmodelc"
        ) else {
            self.model = nil
            return
        }
        // `MLModel(contentsOf:)` accepts the precompiled `.mlmodelc` URL.
        self.model = try? MLModel(contentsOf: url)
    }

    public var isLoaded: Bool { model != nil }

    /// Feed mono 16 kHz Float32 audio samples.
    ///
    /// Returns one `Reason.ok(probability:)` per consumed 576-sample window,
    /// or `.modelNotLoaded` / `.inferenceFailed(_)` if the model isn't usable.
    /// Partial frames (where we haven't yet accumulated 576 samples) return
    /// `nil`.
    public func append(_ samples: [Float]) -> Reason? {
        guard model != nil else { return .modelNotLoaded }

        buffer.append(contentsOf: samples)
        guard buffer.count >= SileroVAD.windowSize else { return nil }

        let slice = Array(buffer.prefix(SileroVAD.windowSize))
        buffer.removeFirst(SileroVAD.windowSize)

        return run(slice)
    }

    /// Number of samples still buffered toward the next inference window.
    public var pendingSamples: Int { buffer.count }

    /// Run one inference and update LSTM state. Public so the Swift bridge
    /// can also drive the model directly during tests/benchmark.
    public func run(_ samples: [Float]) -> Reason {
        guard let model else { return .modelNotLoaded }
        guard samples.count == SileroVAD.windowSize else {
            return .inferenceFailed("wrong window size: \(samples.count)")
        }

        do {
            let audioArr = try MLMultiArray(
                shape: [1, 1, NSNumber(value: SileroVAD.windowSize)],
                dataType: .float16
            )
            let hArr = try MLMultiArray(
                shape: [1, 1, NSNumber(value: SileroVAD.stateSize)],
                dataType: .float16
            )
            let cArr = try MLMultiArray(
                shape: [1, 1, NSNumber(value: SileroVAD.stateSize)],
                dataType: .float16
            )
            fillMLArray(audioArr, with: samples)
            storeFloat16State(h, into: hArr)
            storeFloat16State(c, into: cArr)

            let provider = SileroVADInputs(audio: audioArr, h: hArr, c: cArr)
            let out = try model.prediction(from: provider)

            let probabilityArr = out.featureValue(for: "probability")!.multiArrayValue!
            let hOutArr = out.featureValue(for: "h_out")!.multiArrayValue!
            let cOutArr = out.featureValue(for: "c_out")!.multiArrayValue!

            let prob = readScalar(probabilityArr)
            loadFloat16State(hOutArr, into: &h)
            loadFloat16State(cOutArr, into: &c)
            return .ok(probability: prob)
        } catch {
            return .inferenceFailed(String(describing: error))
        }
    }

    // MARK: - private helpers

    private func fillMLArray(_ target: MLMultiArray, with src: [Float]) {
        let ptr = target.dataPointer.bindMemory(to: Float16.self, capacity: src.count)
        for i in 0..<src.count { ptr.advanced(by: i).pointee = Float16(src[i]) }
    }

    private func loadFloat16State(_ src: MLMultiArray, into dst: inout [Float16]) {
        let ptr = src.dataPointer.bindMemory(to: Float16.self, capacity: dst.count)
        for i in 0..<dst.count { dst[i] = ptr.advanced(by: i).pointee }
    }

    private func storeFloat16State(_ src: [Float16], into dst: MLMultiArray) {
        let ptr = dst.dataPointer.bindMemory(to: Float16.self, capacity: src.count)
        for i in 0..<src.count { ptr.advanced(by: i).pointee = src[i] }
    }

    private func readScalar(_ source: MLMultiArray) -> Float {
        let ptr = source.dataPointer.bindMemory(to: Float16.self, capacity: 1)
        return Float(ptr.pointee)
    }
}

/// Conforming input container so `MLModel.prediction(from:)` is type-safe.
private final class SileroVADInputs: NSObject, MLFeatureProvider {
    let audio: MLMultiArray
    let h: MLMultiArray
    let c: MLMultiArray

    init(audio: MLMultiArray, h: MLMultiArray, c: MLMultiArray) {
        self.audio = audio
        self.h = h
        self.c = c
    }

    var featureNames: Set<String> { ["audio", "h", "c"] }

    func featureValue(for featureName: String) -> MLFeatureValue? {
        switch featureName {
        case "audio": return MLFeatureValue(multiArray: audio)
        case "h":     return MLFeatureValue(multiArray: h)
        case "c":     return MLFeatureValue(multiArray: c)
        default:      return nil
        }
    }
}
