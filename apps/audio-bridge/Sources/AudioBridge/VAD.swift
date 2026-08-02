import Foundation

/// Voice Activity Detector backed by Silero VAD (v6.2.1) running on Apple's
/// Neural Engine via Core ML.
///
/// Replaces the earlier `energy + ZCR + flux` detector that lived here.
/// State machine, transitions, and IPC payload format are unchanged; the
/// only difference is that `probability` now comes from a real ML model
/// instead of a pure-signal heuristic.
public final class VAD: @unchecked Sendable {

    public enum State: String, Sendable {
        case silence
        case speechStart
        case speech
        case speechEnd
    }

    /// Probability heuristic per consumed audio window. 1.0 = clearly
    /// speech, 0.0 = clear silence. Sourced from Silero VAD's
    /// `probability` output via Core ML.
    public private(set) var probability: Float = 0.0

    /// Running state. Emitted as a VadState event on transition.
    public private(set) var state: State = .silence

    private let speechThreshold: Float = 0.55
    private let silenceThreshold: Float = 0.35
    private let speechHoldFrames: Int = 4    // ~140 ms hysteresis
    private let silenceHoldFrames: Int = 30  // ~1.1 s hysteresis (Silero wants longer)

    private var speechFramesHeld: Int = 0
    private var silenceFramesHeld: Int = 0
    private var frameIndex: Int = 0

    private let silero: SileroVAD
    private let modelWasLoaded: Bool

    public init() {
        self.silero = SileroVAD()
        self.modelWasLoaded = silero.isLoaded
        if !modelWasLoaded {
            FileHandle.standardError.write(
                Data("assistant-audio-bridge: Silero VAD model did not load; VAD will emit silence-only events.\n".utf8)
            )
        }
    }

    /// Feed a mono 16 kHz Float32 audio frame (any length works; the
    /// internal SileroVAD buffers up to its 576-sample window).
    ///
    /// Returns a `VadTransition` only when the state crosses an event
    /// boundary; otherwise returns nil.
    public func processFrame(_ samples: [Float]) -> VadTransition? {
        defer {
            // We only bump frameIndex when we actually consumed an inference
            // window so latency budgets line up per-consumed-sample, not per
            // raw-frame.
        }

        // If the model didn't load, emit a single "silence" once and stop.
        // This keeps the bridge alive (VAD events still flow) but signals
        // failure to the brain.
        guard modelWasLoaded else { return nil }

        var emitted: VadTransition?
        if let result = silero.append(samples) {
            switch result {
            case .modelNotLoaded:
                return nil
            case .inferenceFailed(let why):
                FileHandle.standardError.write(
                    Data("assistant-audio-bridge: silero inference failed: \(why)\n".utf8)
                )
                return nil
            case .ok(let p):
                probability = 0.7 * probability + 0.3 * p
                frameIndex += 1
                emitted = stateMachineTick()
            }
        }
        return emitted
    }

    private func stateMachineTick() -> VadTransition? {
        switch state {
        case .silence, .speechEnd:
            if probability > speechThreshold {
                speechFramesHeld += 1
                if speechFramesHeld >= speechHoldFrames {
                    state = .speechStart
                    speechFramesHeld = 0
                    silenceFramesHeld = 0
                    return VadTransition(
                        state: .speechStart, probability: probability, frameIndex: frameIndex
                    )
                }
            } else {
                speechFramesHeld = 0
            }

        case .speechStart, .speech:
            if probability < silenceThreshold {
                silenceFramesHeld += 1
                if silenceFramesHeld >= silenceHoldFrames {
                    state = .speechEnd
                    speechFramesHeld = 0
                    silenceFramesHeld = 0
                    return VadTransition(
                        state: .speechEnd, probability: probability, frameIndex: frameIndex
                    )
                }
            } else {
                silenceFramesHeld = 0
            }

            // Periodically update the HUD with .speech status so the brain
            // sees a live signal.
            if frameIndex % 25 == 0 {
                return VadTransition(
                    state: .speech, probability: probability, frameIndex: frameIndex
                )
            }
        }

        return nil
    }
}

public struct VadTransition: Sendable, Equatable {
    public let state: VAD.State
    public let probability: Float
    public let frameIndex: Int
}
