import ArgumentParser
import AVFoundation
import Foundation

/// AudioBridge entry. Wires together AudioEngine → VAD → STT → WakeWord → IPC.
@main
struct AudioBridgeMain: AsyncParsableCommand {

    static let configuration = CommandConfiguration(
        commandName: "assistant-audio-bridge",
        abstract: "Apple-native audio bridge for the assistant (Phase 1)."
    )

    @Option(name: .long, help: "WhisperKit model name (tiny.en | base.en | small.en).")
    var model: String = "tiny.en"

    @Option(name: .long, help: "Unix socket path to the Python brain.")
    var audioSocket: String = "/tmp/assistant-audio.sock"

    @Option(name: .long, help: "Comma-separated wake phrases (lower-case, white-space tokenized).")
    var wakePhrases: String = "hey assistant"

    @Flag(help: "Run STT only on VAD-gated utterances (no sliding-window partials).")
    var noPartials: Bool = false

    @Flag(help: "Enable VoiceProcessingIO (AEC/AGC/NS). OFF by default: VPIO is macOS's voice-call mode and makes the OS duck (attenuate) every other app's audio — music, YouTube, browsers, games, external speakers. A passive always-listening assistant must not enter that mode. Opt in only if you accept system-wide ducking in exchange for hardware echo cancellation.")
    var voiceProcessing: Bool = false

    @Option(help: "Optional path to dump the post-gain mono frames as a raw f32 WAV (diagnostic).")
    var dumpAudio: String? = nil

    @Option(help: "Selftest: transcribe this raw f32 16 kHz mono file and print the timing (diagnostic).")
    var selftest: String? = nil

    /// Main async task.
    func run() async throws {
        if let path = selftest {
            try await Self.runSelftest(path)
            return
        }
        log("assistant-audio-bridge starting; socket=\(audioSocket)")

        let resolvedModel = STT.Model(rawValue: model) ?? .tinyEn
        let stt = STT(modelName: resolvedModel)

        // Eagerly try to load the model in the background; if it fails, keep
        // going — STT emits nothing until the user installs models.
        Task.detached(priority: .background) {
            let ok = await stt.loadIfNeeded()
            self.log(ok ? "WhisperKit model loaded: \(self.model)"
                        : "WhisperKit model not loaded; STT events will not fire until installed.")
        }

        let vAD = VAD()
        let ipc = BridgeClient(
            socketPath: audioSocket,
            onStateChange: { open in
                self.log(open ? "ipc: connected to brain" : "ipc: disconnected from brain")
            }
        )
        ipc.start()
        let wakeMatcher = WakeWordMatcher(
            phrases: wakePhrases.split(separator: ",").map {
                $0.trimmingCharacters(in: .whitespacesAndNewlines)
            }
        )

        let audio = AudioEngine()
        try? audio.prepare(useVoiceProcessing: voiceProcessing)
        log("audio input node: \(audio.inputNodeInfo())")
        log(voiceProcessing
            ? "voice processing: ENABLED (VPIO voice-call mode; macOS will duck other apps' audio)"
            : "voice processing: disabled (passive raw mic capture; no system audio ducking)")

        // Request microphone access explicitly so the TCC prompt appears and
        // we can log the outcome — frames only flow once access is granted.
        switch AVCaptureDevice.authorizationStatus(for: AVMediaType.audio) {
        case .authorized:
            log("microphone: authorized")
        case .notDetermined:
            let granted = await AVCaptureDevice.requestAccess(for: AVMediaType.audio)
            log(granted ? "microphone: granted" : "microphone: DENIED by user")
        case .denied:
            log("microphone: DENIED — enable in System Settings > Privacy & Security > Microphone")
        case .restricted:
            log("microphone: restricted")
        @unknown default:
            log("microphone: unknown authorization status")
        }

        // Buffers used by the orchestrator.
        var utteranceBuffer: [Float] = []
        // Rolling pre-roll (~1.2 s of the most recent audio). Prepended to the
        // utterance on speech start: WhisperKit's accuracy improves a lot with
        // a little pre-utterance context, and the small model otherwise
        // garbles the leading wake phrase ("hey assistant" → "here's a student").
        var preRoll: [Float] = []
        let preRollSamples = Int(AudioEngine.targetSampleRate * 1.2)
        var utteranceId: String = "u-1"
        var lastPartialEmit: Date = .distantPast
        var frameCounter: Int = 0

        let stream = audio.frames

        // Start the audio engine on a background task.
        Task.detached(priority: .userInitiated) {
            do {
                try audio.start()
            } catch {
                self.log("audio.start failed: \(error)")
                throw BridgeStartupError.engineFailed
            }
        }
        log("audio engine started; awaiting frames")

        // Stream consumer.
        var sentFrames = 0
        var rmsAccum: Double = 0
        var lastFrameLog: Date = .distantPast
        var dump: WavDumper?
        if let path = dumpAudio {
            dump = WavDumper(path: path, sampleRate: Int(AudioEngine.targetSampleRate))
            log("audio dump: \(path)")
        }
        for await frame in stream {
            frameCounter += 1
            sentFrames += 1
            dump?.append(frame)
            // Always keep the last ~1.2 s for WhisperKit context.
            preRoll.append(contentsOf: frame)
            if preRoll.count > preRollSamples {
                preRoll.removeFirst(preRoll.count - preRollSamples)
            }
            let peak = frame.map { Double($0 * $0) }.reduce(0, +) / Double(max(1, frame.count))
            rmsAccum += peak
            if Date().timeIntervalSince(lastFrameLog) >= 5.0 {
                lastFrameLog = Date()
                log("audio frames: \(sentFrames) in last 5 s; total \(frameCounter); vad_prob=\(String(format: "%.2f", vAD.probability)); rms=\(String(format: "%.5f", sqrt(rmsAccum / Double(max(1, sentFrames))))); raw_peak=\(String(format: "%.5f", audio.lastRawPeak)); agc_gain=\(String(format: "%.1f", audio.currentGain))")
                sentFrames = 0
                rmsAccum = 0
            }

            // Per ADR-018: forward each PCM frame to the brain so it can
            // run the wake-word detector (openWakeWord) and any future
            // audio classifier. ~128 KB/s for 16 kHz mono Float32; well
            // inside the Unix-socket budget.
            ipc.send(AudioFramePayload(
                samples: frame,
                sampleRateHz: Int(AudioEngine.targetSampleRate),
                frameIndex: frameCounter
            ))

            // 1. VAD — emit state transitions to the brain.
            if let transition = vAD.processFrame(frame) {
                switch transition.state {
                case .speechStart:
                    utteranceId = "u-\(frameCounter)"
                    // Seed the utterance with the pre-roll so WhisperKit has
                    // context for the wake phrase.
                    utteranceBuffer = Array(preRoll)
                    ipc.send(VadStatePayload(
                        state: "speech_start",
                        prob: Double(transition.probability),
                        frame: transition.frameIndex
                    ))
                case .speech:
                    // Periodic HUD status (~1/s) so the brain sees a live signal.
                    ipc.send(VadStatePayload(
                        state: "speech",
                        prob: Double(transition.probability),
                        frame: transition.frameIndex
                    ))
                case .speechEnd:
                    ipc.send(VadStatePayload(
                        state: "speech_end",
                        prob: Double(transition.probability),
                        frame: transition.frameIndex
                    ))
                case .silence:
                    break
                }
            }

            // 2. Accumulate EVERY frame while the VAD is in a speech state
            //    (the `.speech` transitions above are sparse ~1/s HUD updates;
            //    the buffer must grow continuously). Emit streaming partials
            //    (~1/s, trailing 6 s) and, on utterance end, the final
            //    transcript for the FULL buffer.
            switch vAD.state {
            case .speechStart, .speech:
                utteranceBuffer.append(contentsOf: frame)
                if Date().timeIntervalSince(lastPartialEmit) >= 1.0,
                   utteranceBuffer.count > Int(AudioEngine.targetSampleRate * 1.5) {
                    lastPartialEmit = Date()
                    let tailStart = max(0, utteranceBuffer.count - Int(AudioEngine.targetSampleRate * 6.0))
                    let tail = Array(utteranceBuffer[tailStart...])
                    let utt = utteranceId
                    Task.detached(priority: .userInitiated) {
                        let text = (try? await stt.transcribe(tail)) ?? ""
                        guard !text.isEmpty else { return }
                        // Bridge-side wake matcher (ADR-016): fires if a wake
                        // phrase leads the partial.
                        if let phrase = wakeMatcher.matchPartial(text) {
                            ipc.send(WakeWordPayload(
                                word: phrase,
                                confidence: 1.0,
                                model_id: "whisperkit-partial-matcher"
                            ))
                        }
                        ipc.send(SttPartialPayload(
                            text: text,
                            language: "en",
                            utterance_id: utt
                        ))
                    }
                }
            case .speechEnd, .silence:
                if !utteranceBuffer.isEmpty {
                    let finalSamples = utteranceBuffer
                    let utt = utteranceId
                    utteranceBuffer.removeAll(keepingCapacity: true)
                    Task.detached(priority: .userInitiated) {
                        let text = (try? await stt.transcribe(finalSamples)) ?? ""
                        // Lenient wake check on the FULL transcript too: the
                        // first partial often misses the wake phrase (the
                        // small WhisperKit model garbles it), but the
                        // full-utterance transcription reliably contains
                        // "assistant". Emit the wake BEFORE the final so the
                        // shell enters Listening, then the final opens the
                        // turn. The shell dedups duplicate wakes.
                        if let phrase = wakeMatcher.matchPartial(text) {
                            ipc.send(WakeWordPayload(
                                word: phrase,
                                confidence: 1.0,
                                model_id: "whisperkit-transcript-matcher"
                            ))
                        }
                        // Strip a leading wake phrase so the turn is just the
                        // user's request.
                        let cleaned = stripWakePhrase(text, phrases: wakeMatcher.phrases)
                        if !cleaned.isEmpty {
                            ipc.send(SttFinalPayload(
                                text: cleaned,
                                language: "en",
                                utterance_id: utt
                            ))
                        }
                    }
                }
            }
        }

        log("frame stream ended; bridge shutting down")
        ipc.stop()
        audio.stop()
    }

    func log(_ msg: String) {
        let ts = ISO8601DateFormatter().string(from: Date())
        FileHandle.standardError.write(Data("[\(ts)] \(msg)\n".utf8))
    }

    static func runSelftest(_ path: String) async throws {
        let stt = STT(modelName: .baseEn)
        let audio = readRawF32(path)
        print("selftest: loaded \(audio.count) samples (\(Double(audio.count)/16000.0)s @ 16kHz)")
        let t0 = Date()
        let ok = await stt.loadIfNeeded()
        print("selftest: model load \(ok) in \(Date().timeIntervalSince(t0))s")
        let t1 = Date()
        let text = (try? await stt.transcribe(audio)) ?? ""
        let dt = Date().timeIntervalSince(t1)
        print("selftest: transcribe \(audio.count) samples → \"\(text)\" in \(String(format: "%.2f", dt))s")
        print("selftest: wake matcher → \(WakeWordMatcher(phrases: ["hey assistant"]).matchPartial(text) ?? "NO MATCH")")
        print("selftest: stripped → \"\(stripWakePhrase(text, phrases: ["hey assistant"]))\"")
    }
}

enum BridgeStartupError: Error {
    case engineFailed
}

/// Read a raw little-endian Float32 mono file at 16 kHz.
func readRawF32(_ path: String) -> [Float] {
    guard let data = try? Data(contentsOf: URL(fileURLWithPath: path)) else { return [] }
    let n = data.count / 4
    var out = [Float](repeating: 0, count: n)
    data.withUnsafeBytes { (raw: UnsafeRawBufferPointer) in
        let floats = raw.bindMemory(to: Float32.self)
        for i in 0..<n { out[i] = floats[i] }
    }
    return out
}

/// Minimal raw little-endian Float32 mono dump for diagnostics (no header).
final class WavDumper {
    private let handle: FileHandle
    private var sampleCount: Int = 0

    init?(path: String, sampleRate: Int) {
        guard let h = FileHandle(forWritingAtPath: path) ?? {
            FileManager.default.createFile(atPath: path, contents: nil)
            return FileHandle(forWritingAtPath: path)
        }() else { return nil }
        self.handle = h
        _ = sampleRate
    }

    func append(_ samples: [Float]) {
        var buf = Data(count: samples.count * 4)
        buf.withUnsafeMutableBytes { (ptr: UnsafeMutableRawBufferPointer) in
            let dst = ptr.bindMemory(to: Float32.self)
            for (i, s) in samples.enumerated() { dst[i] = s }
        }
        sampleCount += samples.count
        handle.write(buf)
    }

    deinit {
        try? handle.close()
    }
}

/// Remove a leading wake phrase from a transcript, along with trailing
/// punctuation/whitespace. Handles WhisperKit's loose renderings:
/// "hey assistant what's the weather" / "here's the assistant what's the
/// weather" / "assistant what's the weather" → "what's the weather".
func stripWakePhrase(_ text: String, phrases: [String]) -> String {
    let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
    let words = trimmed.split(separator: " ")
    let filler = Set(["hey", "here", "here's", "here is", "he", "a", "the", "hi"])
    var i = 0
    var strippedAny = false
    while i < words.count {
        let w = words[i].lowercased()
            .trimmingCharacters(in: CharacterSet(charactersIn: ",.;:!?\"'"))
        if w.contains("assist") || filler.contains(w) {
            i += 1
            strippedAny = true
        } else {
            break
        }
    }
    guard strippedAny else { return trimmed }
    let rest = words.dropFirst(i).joined(separator: " ")
    return rest.trimmingCharacters(in: CharacterSet(charactersIn: " ,.!?;:"))
}
