import Darwin
import Foundation

/// Unix-socket JSON-RPC client that talks to the Python brain.
///
/// Wire format: 4-byte big-endian length + UTF-8 JSON payload, matching
/// `assistant.ipc.protocol` on the Python side. Reconnects with exponential
/// backoff if the socket isn't bound yet (brain still booting).
///
/// Implemented with a plain POSIX socket (not NWConnection): Network.framework's
/// unix-socket path does not reliably deliver to the brain's asyncio server,
/// while a raw `connect()`+`write()` does.
public final class BridgeClient: @unchecked Sendable {

    public enum Socket: String {
        case audio = "/tmp/assistant-audio.sock"
    }

    private let socketPath: String
    private let queue = DispatchQueue(label: "assistant.audio-bridge.ipc")
    private var fd: Int32 = -1
    private var reconnectAttempts: Int = 0
    private var isOpen: Bool = false { didSet { stateUpdate?(isOpen) } }
    private var stateUpdate: ((Bool) -> Void)?

    public init(socketPath: String = Socket.audio.rawValue,
                onStateChange: ((Bool) -> Void)? = nil) {
        self.socketPath = socketPath
        self.stateUpdate = onStateChange
    }

    public func start() {
        queue.async { [weak self] in self?.connect() }
    }

    public func stop() {
        queue.async { [weak self] in self?.tearDown() }
    }

    /// Send a JSON payload framed as `>I len + utf8`.
    public func send(_ payload: Encodable) {
        queue.async { [weak self] in
            guard let self else { return }
            guard let data = try? JSONEncoder().encode(payload) else { return }
            self.sendFramed(data)
        }
    }

    // MARK: - private

    private func connect() {
        let path = socketPath
        let sock = socket(AF_UNIX, SOCK_STREAM, 0)
        guard sock >= 0 else {
            log("ipc: socket() failed (\(errno))")
            scheduleReconnect()
            return
        }
        var addr = sockaddr_un()
        addr.sun_family = sa_family_t(AF_UNIX)
        let pathBytes = Array(path.utf8)
        let sunPathOffset = MemoryLayout.offset(of: \sockaddr_un.sun_path) ?? 2
        let rc: Int32 = withUnsafeMutableBytes(of: &addr) { raw in
            guard let base = raw.baseAddress else { return -1 }
            memcpy(base.advanced(by: sunPathOffset), pathBytes, min(pathBytes.count, 104))
            return Darwin.connect(sock, base.assumingMemoryBound(to: sockaddr.self),
                                  socklen_t(MemoryLayout<sockaddr_un>.size))
        }
        if rc == 0 {
            self.fd = sock
            self.isOpen = true
            self.reconnectAttempts = 0
            log("ipc: connected to brain")
        } else {
            close(sock)
            log("ipc: connect failed (\(errno))")
            self.isOpen = false
            scheduleReconnect()
        }
    }

    private func scheduleReconnect() {
        reconnectAttempts += 1
        let delay = min(5.0, pow(2.0, Double(reconnectAttempts) - 1) * 0.5)
        queue.asyncAfter(deadline: .now() + delay) { [weak self] in self?.connect() }
    }

    private func tearDown() {
        if fd >= 0 { close(fd); fd = -1 }
        isOpen = false
    }

    private func sendFramed(_ payload: Data) {
        guard fd >= 0, isOpen else {
            log("ipc: send skipped (not open)")
            return
        }
        var framed = Data()
        var len = UInt32(payload.count).bigEndian
        withUnsafeBytes(of: &len) { framed.append(contentsOf: $0) }
        framed.append(payload)
        let rc = framed.withUnsafeBytes { (raw: UnsafeRawBufferPointer) -> Int in
            write(fd, raw.baseAddress, raw.count)
        }
        if rc < 0 {
            log("ipc: write failed (\(errno)); reconnecting")
            close(fd); fd = -1
            isOpen = false
            scheduleReconnect()
        }
    }

    private func log(_ msg: String) {
        FileHandle.standardError.write(Data("[\(ISO8601DateFormatter().string(from: Date()))] \(msg)\n".utf8))
    }
}

/// JSON payloads for messages going from the bridge to the brain.
public enum AudioMessage: String, Codable, Sendable {
    case vad_state
    case wake_word
    case stt_partial
    case stt_final
    case error
}

public struct VadStatePayload: Codable, Sendable {
    public let id: String
    public let type: String  // "vad_state"
    public let state: String  // "silence"|"speech_start"|"speech"
    public let speech_prob: Double
    public let frame_index: Int
    public let ts_ms: UInt64

    public init(state: String, prob: Double, frame: Int) {
        self.id = UUID().uuidString
        self.type = AudioMessage.vad_state.rawValue
        self.state = state
        self.speech_prob = prob
        self.frame_index = frame
        self.ts_ms = UInt64(Date().timeIntervalSince1970 * 1000)
    }
}

public struct WakeWordPayload: Codable, Sendable {
    public let id: String
    public let type: String  // "wake_word"
    public let word: String
    public let confidence: Double
    public let model_id: String
    public let ts_ms: UInt64

    public init(word: String, confidence: Double, model_id: String) {
        self.id = UUID().uuidString
        self.type = AudioMessage.wake_word.rawValue
        self.word = word
        self.confidence = confidence
        self.model_id = model_id
        self.ts_ms = UInt64(Date().timeIntervalSince1970 * 1000)
    }
}

public struct SttPartialPayload: Codable, Sendable {
    public let id: String
    public let type: String  // "stt_partial"
    public let text: String
    public let language: String?
    public let utterance_id: String
    public let ts_ms: UInt64

    public init(text: String, language: String?, utterance_id: String) {
        self.id = UUID().uuidString
        self.type = AudioMessage.stt_partial.rawValue
        self.text = text
        self.language = language
        self.utterance_id = utterance_id
        self.ts_ms = UInt64(Date().timeIntervalSince1970 * 1000)
    }
}

public struct SttFinalPayload: Codable, Sendable {
    public let id: String
    public let type: String  // "stt_final"
    public let text: String
    public let language: String?
    public let utterance_id: String
    public let audio_path: String?
    public let ts_ms: UInt64

    public init(text: String, language: String?, utterance_id: String, audio_path: String? = nil) {
        self.id = UUID().uuidString
        self.type = AudioMessage.stt_final.rawValue
        self.text = text
        self.language = language
        self.utterance_id = utterance_id
        self.audio_path = audio_path
        self.ts_ms = UInt64(Date().timeIntervalSince1970 * 1000)
    }
}

/// Forwarded 16 kHz mono Float32 PCM payload from the Swift bridge to
/// the Python brain. Per ADR-018 the brain runs the wake-word detector
/// on the forwarded PCM; in Phase 2 the brain can additionally run any
/// other audio-event detector (e.g. emotion, cough, custom commands).
///
/// Encoding is base64 of little-endian Float32 mono PCM. A 20 ms frame
/// at 16 kHz is 320 samples = 1280 bytes raw = ~1.71 KB base64-encoded.
public struct AudioFramePayload: Codable, Sendable {
    public let id: String
    public let type: String        // "audio_frame"
    public let samples_b64: String  // base64 of Float32 PCM
    public let sample_rate_hz: Int
    public let frame_index: Int
    public let stream_id: String
    public let ts_ms: UInt64

    public init(samples: [Float], sampleRateHz: Int, frameIndex: Int, streamId: String = "main") {
        self.id = UUID().uuidString
        self.type = "audio_frame"
        self.sample_rate_hz = sampleRateHz
        self.frame_index = frameIndex
        self.stream_id = streamId
        self.ts_ms = UInt64(Date().timeIntervalSince1970 * 1000)

        // Float32 little-endian → Data → base64.
        // `Data(count:)` (not `capacity:`) so `withUnsafeMutableBytes`
        // exposes the full sample range — `Data(capacity:)` has count 0 and
        // the writes would assert at runtime.
        var raw = Data(count: samples.count * 4)
        raw.withUnsafeMutableBytes { rawPtr in
            let dst = rawPtr.bindMemory(to: Float32.self)
            for (i, s) in samples.enumerated() {
                dst[i] = s
            }
        }
        self.samples_b64 = raw.base64EncodedString()
    }
}
