import Foundation
import AVFoundation
import CoreAudio

/// Apple-native mic capture using AVAudioEngine's plain input tap.
///
/// VoiceProcessingIO (VPIO) is available as an opt-in (`prepare`'s
/// `useVoiceProcessing`), but it is OFF by default: VPIO is macOS's
/// "voice call / communications" mode, and in that mode the OS attenuates
/// ("ducks") every other app's output — music, YouTube, browsers, games,
/// external speakers and Bluetooth alike. A continuously-listening
/// desktop assistant must be a *passive listener*: it records raw PCM like
/// any recording app (the approach Siri, ChatGPT Desktop, Raycast AI and
/// Cursor Voice all take) and leaves the system's output routing alone.
/// The ambient-noise and low-gain mic compensation that VPIO would provide
/// is done in software below (high-pass + fixed pre-gain + tanh soft-clip).
///
/// We tap the input node, resample hardware 48 kHz (any channel count)
/// Float32 → 16 kHz mono Float32 (the format WhisperKit + openWakeWord
/// expect), and forward 20 ms frames (320 samples) downstream as a Swift
/// `AsyncStream` of uniformly-sized frames.
///
/// # Default-input-device following (ADR-029)
///
/// `AVAudioEngine` binds its input node to the system's *default input
/// device* at engine start and does not follow later changes — if the user
/// switches the input in System Settings, or the current mic disappears
/// (Continuity mic sleeps, Bluetooth/USB unplugged), the engine keeps the
/// stale device and delivers silence/zeros. To behave like Siri/FaceTime/
/// Zoom/Discord, this class observes the platform-native
/// `kAudioHardwarePropertyDefaultInputDevice` change notification
/// (`AudioObjectAddPropertyListenerBlock` on `kAudioObjectSystemObject` —
/// event-based, no polling) plus `kAudioHardwarePropertyDevices`
/// connect/disconnect changes, and on any change it tears down and rebuilds
/// the capture graph against whatever device macOS currently considers the
/// default. The `frames` stream is unaffected — no restart of the consumer,
/// wake word, or STT is required.
public final class AudioEngine: @unchecked Sendable {

    public static let targetSampleRate: Double = 16_000
    public static let targetChannelCount: AVAudioChannelCount = 1
    public static let frameMillis: Double = 20  // each frame is 20 ms

    /// Recreated on every default-input-device change; a fresh engine always
    /// resolves the current default input device at start.
    private var engine = AVAudioEngine()
    private let ioLock = NSLock()

    /// Guards capture state shared between the boot/`start()` caller thread
    /// and the CoreAudio device-listener queue. Deliberately SEPARATE from
    /// `ioLock`, which the audio render thread takes briefly when yielding a
    /// frame — the reconfigure path must never hold the lock that a render
    /// callback can block on.
    private let stateLock = NSLock()

    /// Continuation-yielded frames. Multi-consumer-safe via a single consumer
    /// (the AudioBridge glue code) which broadcasts to VAD/WakeWord/STT modules.
    private var continuation: AsyncStream<[Float]>.Continuation?
    public lazy var frames: AsyncStream<[Float]> = {
        AsyncStream { continuation = $0 }
    }()

    // MARK: - device-following state

    private var useVoiceProcessing: Bool = false
    private var isRunning = false
    private var isReconfiguring = false
    /// UID of the input device the capture graph is (or last was) bound to.
    private var activeDeviceUID: String?
    /// Last time the input tap yielded a frame. The capture-stall watchdog uses
    /// this to detect a frozen tap (sleep/wake or a CoreAudio HAL hang can stall
    /// AVAudioEngine WITHOUT a default-input-device change event) and rebuild the
    /// graph so the assistant keeps hearing after sleep.
    private var lastFrameAt = Date()

    /// Serial queue for CoreAudio device-change callbacks. Never the audio
    /// render thread, so engine stop/start + tap rebuild are legal here.
    private let deviceQueue = DispatchQueue(label: "assistant.audio-bridge.devices")
    private var defaultInputListener: AudioObjectPropertyListenerBlock?
    private var devicesListener: AudioObjectPropertyListenerBlock?

    public init() {}

    // MARK: - lifecycle

    /// Install the input tap, arm the default-input-device observer, and
    /// prepare the engine.
    ///
    /// Voice processing is OFF by default (see the class doc — VPIO makes
    /// macOS duck every other app's audio). Pass `useVoiceProcessing: true`
    /// only if you explicitly accept the voice-call ducking in exchange for
    /// hardware AEC/AGC/NS. When VPIO is enabled, `setVoiceProcessingEnabled`
    /// reconfigures the input node, so it must run BEFORE the tap is
    /// installed (a tap installed first is invalidated), and
    /// `engine.prepare()` must run before `start()` for the input node to
    /// deliver frames.
    public func prepare(useVoiceProcessing: Bool = false) throws {
        self.useVoiceProcessing = useVoiceProcessing
        if useVoiceProcessing {
            do {
                try enableVoiceProcessing()
                applyMinimalOtherAudioDucking()
            } catch {
                FileHandle.standardError.write(
                    Data("assistant-audio-bridge: voice-processing unavailable: \(error)\n".utf8)
                )
            }
        }
        installTap()
        engine.prepare()
        startObservingDevices()
    }

    public func start() throws {
        stateLock.lock()
        let currentDefault = deviceUID(currentDefaultInputDeviceID())
        activeDeviceUID = currentDefault
        stateLock.unlock()
        // Ensure the active mic is unmuted and at a usable level BEFORE capture
        // starts (see normalizeInputLevel — macOS can leave the default input
        // muted/at zero volume after sleep or a device change).
        normalizeInputLevel(deviceID: currentDefaultInputDeviceID())
        try engine.start()
        stateLock.lock()
        isRunning = true
        lastFrameAt = Date()
        stateLock.unlock()
        log("capture started on \(currentDefault ?? "?")")
        startLevelNormalization()
    }

    public func stop() {
        stateLock.lock()
        isRunning = false
        stateLock.unlock()
        stopObservingDevices()
        stopLevelNormalization()
        engine.stop()
    }

    deinit {
        stopObservingDevices()
        stopLevelNormalization()
    }

    /// Current input gain (diagnostic).
    public var currentGain: Float { inputGain }

    /// Diagnostic string describing the input node's hardware format, so we
    /// can tell whether the tap will produce frames at all.
    public func inputNodeInfo() -> String {
        let input = engine.inputNode
        let fmt = input.outputFormat(forBus: 0)
        let mic = AVCaptureDevice.default(for: .audio)?.localizedName ?? "?"
        return "format=\(fmt.sampleRate)Hz channels=\(fmt.channelCount) device=\(mic)"
    }

    // MARK: - voice processing

    /// Configure the input node for AEC/AGC/NS. AVAudioEngine on macOS exposes
    /// these via the input node's `voiceProcessingEnabled` flag.
    private func enableVoiceProcessing() throws {
        let input = engine.inputNode
        do {
            try input.setVoiceProcessingEnabled(true)
        } catch {
            // Older hosts / unsupported hardware: keep going without AEC.
            throw error
        }
    }

    /// Best-effort mitigation when VPIO is explicitly opted into (macOS 14+).
    /// VPIO's whole reason for existing is voice-chat ducking of other audio;
    /// the platform only exposes *levels* (default/min/mid/max) — there is no
    /// "no ducking" mode. We pin the lowest level and disable advanced
    /// (voice-activity-driven) ducking so the opt-in path is as unobtrusive as
    /// the OS allows. This is defense-in-depth only; the production config does
    /// not use VPIO at all.
    private func applyMinimalOtherAudioDucking() {
        if #available(macOS 14.0, *) {
            let config = AVAudioVoiceProcessingOtherAudioDuckingConfiguration(
                enableAdvancedDucking: false,
                duckingLevel: .min
            )
            engine.inputNode.voiceProcessingOtherAudioDuckingConfiguration = config
        }
    }

    // MARK: - input level normalization

    /// Periodic watchdog that re-normalizes the input level while capturing AND
    /// detects a stalled capture tap (sleep/wake or a CoreAudio HAL hang can
    /// freeze AVAudioEngine's input tap WITHOUT a default-input-device change
    /// event). macOS can mute a default input device or drop its volume to zero
    /// after a sleep/wake cycle without a device-UID change (so the
    /// device-following listener above doesn't fire). The watchdog guarantees
    /// the mic is never silently left muted or frozen, and the capture tap is
    /// rebuilt when it stalls — the failure modes where the whole voice
    /// pipeline goes deaf (tap delivers near-silence, WhisperKit transcribes
    /// garbage, the wake word never fires) with no process error.
    private var levelTimer: DispatchSourceTimer?

    private func startLevelNormalization() {
        stopLevelNormalization()
        let timer = DispatchSource.makeTimerSource(queue: deviceQueue)
        timer.schedule(deadline: .now() + 5, repeating: 10)
        timer.setEventHandler { [weak self] in
            guard let self else { return }
            let deviceID = self.currentDefaultInputDeviceID()
            self.normalizeInputLevel(deviceID: deviceID)
            self.checkCaptureStall(deviceID: deviceID)
        }
        timer.resume()
        levelTimer = timer
    }

    private func stopLevelNormalization() {
        levelTimer?.cancel()
        levelTimer = nil
    }

    /// If the engine is supposed to be running but the input tap has not yielded
    /// a frame in well over a window — the classic sleep/wake stall — rebuild the
    /// capture graph. A quiet room still yields frames (the tap fires on every
    /// hardware buffer regardless of level); a complete absence of frames for
    /// ~20 s means the tap froze. Run-loop-agnostic: uses the dispatch timer.
    private func checkCaptureStall(deviceID: AudioDeviceID) {
        stateLock.lock()
        let running = isRunning
        let reconfiguring = isReconfiguring
        let staleFor = Date().timeIntervalSince(lastFrameAt)
        stateLock.unlock()
        guard running, !reconfiguring, staleFor > 20 else { return }
        let uid = deviceUID(deviceID)
        stateLock.lock()
        isReconfiguring = true
        stateLock.unlock()
        log("capture tap stalled for \(Int(staleFor))s (likely sleep/wake) — rebuilding graph")
        rebuildGraph(deviceID: deviceID, uid: uid, reason: "capture stall recovery")
        stateLock.lock()
        isReconfiguring = false
        stateLock.unlock()
    }

    /// Ensure the given input device is unmuted and at a usable volume.
    ///
    /// The assistant MUST hear the user — a muted mic or a 0.0 volume is a
    /// silent total failure (no wake word, no STT, no response). If the OS has
    /// muted the device or dropped its volume below the floor, we unmute and
    /// raise it. A user-set volume >= 0.4 is respected.
    private func normalizeInputLevel(deviceID: AudioDeviceID) {
        guard deviceID != kAudioObjectUnknown else { return }

        // 1. Unmute the input if it is muted.
        var muteAddr = AudioObjectPropertyAddress(
            mSelector: kAudioDevicePropertyMute,
            mScope: kAudioObjectPropertyScopeInput,
            mElement: kAudioObjectPropertyElementMain
        )
        var mute: UInt32 = 0
        var muteSize = UInt32(MemoryLayout<UInt32>.size)
        let muteStatus = AudioObjectGetPropertyData(deviceID, &muteAddr, 0, nil, &muteSize, &mute)
        if muteStatus == noErr, mute == 1 {
            var zero: UInt32 = 0
            let setStatus = AudioObjectSetPropertyData(deviceID, &muteAddr, 0, nil, muteSize, &zero)
            log(setStatus == noErr ? "input device was muted — unmuted" : "unmute failed (status \(setStatus))")
        }

        // 2. Raise the volume to a healthy level if it is near zero.
        var volAddr = AudioObjectPropertyAddress(
            mSelector: kAudioDevicePropertyVolumeScalar,
            mScope: kAudioObjectPropertyScopeInput,
            mElement: kAudioObjectPropertyElementMain
        )
        var volume: Float32 = 0
        var volumeSize = UInt32(MemoryLayout<Float32>.size)
        let volStatus = AudioObjectGetPropertyData(deviceID, &volAddr, 0, nil, &volumeSize, &volume)
        if volStatus == noErr, volume < 0.4 {
            var target: Float32 = 0.9
            let setStatus = AudioObjectSetPropertyData(deviceID, &volAddr, 0, nil, volumeSize, &target)
            log(setStatus == noErr ? "input volume was \(volume) — raised to 0.9" : "volume raise failed (status \(setStatus))")
        }
    }

    // MARK: - default-input-device following

    /// Register CoreAudio change listeners for the system's default input
    /// device. Fires when the user changes the input in System Settings, when
    /// the current mic disappears, and when a new mic is connected and becomes
    /// the default — exactly the events we must follow. Event-based; no polling.
    private func startObservingDevices() {
        guard defaultInputListener == nil else { return }

        var defaultAddr = AudioObjectPropertyAddress(
            mSelector: kAudioHardwarePropertyDefaultInputDevice,
            mScope: kAudioObjectPropertyScopeGlobal,
            mElement: kAudioObjectPropertyElementMain
        )
        let defaultBlock: AudioObjectPropertyListenerBlock = { [weak self] _, _ in
            self?.onDevicesChanged()
        }
        defaultInputListener = defaultBlock
        AudioObjectAddPropertyListenerBlock(AudioObjectID(kAudioObjectSystemObject), &defaultAddr, deviceQueue, defaultBlock)

        var devicesAddr = AudioObjectPropertyAddress(
            mSelector: kAudioHardwarePropertyDevices,
            mScope: kAudioObjectPropertyScopeGlobal,
            mElement: kAudioObjectPropertyElementMain
        )
        let devicesBlock: AudioObjectPropertyListenerBlock = { [weak self] _, _ in
            self?.onDevicesChanged()
        }
        devicesListener = devicesBlock
        AudioObjectAddPropertyListenerBlock(AudioObjectID(kAudioObjectSystemObject), &devicesAddr, deviceQueue, devicesBlock)
    }

    private func stopObservingDevices() {
        if let block = defaultInputListener {
            var addr = AudioObjectPropertyAddress(
                mSelector: kAudioHardwarePropertyDefaultInputDevice,
                mScope: kAudioObjectPropertyScopeGlobal,
                mElement: kAudioObjectPropertyElementMain
            )
            AudioObjectRemovePropertyListenerBlock(AudioObjectID(kAudioObjectSystemObject), &addr, deviceQueue, block)
            defaultInputListener = nil
        }
        if let block = devicesListener {
            var addr = AudioObjectPropertyAddress(
                mSelector: kAudioHardwarePropertyDevices,
                mScope: kAudioObjectPropertyScopeGlobal,
                mElement: kAudioObjectPropertyElementMain
            )
            AudioObjectRemovePropertyListenerBlock(AudioObjectID(kAudioObjectSystemObject), &addr, deviceQueue, block)
            devicesListener = nil
        }
    }

    /// Dispatched on `deviceQueue` for BOTH the default-input change and the
    /// device-list (connect/disconnect) change. Re-evaluates the default input
    /// device and rebuilds the capture graph when it differs from the device
    /// the engine is currently bound to. A device connect/disconnect that does
    /// not change the default is a no-op.
    private func onDevicesChanged() {
        stateLock.lock()
        guard isRunning, !isReconfiguring else {
            stateLock.unlock()
            return
        }
        let newDefaultID = currentDefaultInputDeviceID()
        let newUID = deviceUID(newDefaultID)
        guard newUID != activeDeviceUID else {
            stateLock.unlock()
            return
        }
        isReconfiguring = true
        stateLock.unlock()

        rebuildGraph(deviceID: newDefaultID, uid: newUID, reason: "default input device -> \(newUID ?? "?")")

        stateLock.lock()
        isReconfiguring = false
        stateLock.unlock()
    }

    /// Tear down the old capture graph and build a fresh one against the given
    /// device. Shared by the device-change path and the capture-stall watchdog
    /// (sleep/wake can stall AVAudioEngine without changing the device UID, so
    /// the device-change listener alone can't catch it — the stall watchdog
    /// detects a frozen tap and rebuilds here regardless of UID).
    private func rebuildGraph(deviceID: AudioDeviceID, uid: String?, reason: String) {
        // 1. Gracefully stop the existing capture session.
        engine.stop()

        stateLock.lock()
        activeDeviceUID = uid
        lastFrameAt = Date()
        stateLock.unlock()

        // 2. No default input device right now (e.g. the only mic was
        //    unplugged). Pause and wait — macOS re-nominates a default as soon
        //    as a usable input appears, which fires this listener again.
        guard deviceID != kAudioObjectUnknown, let uid, !uid.isEmpty else {
            log("default input device lost (no input device available); capture paused")
            return
        }

        log("\(reason); reconnecting capture")

        // 3. A fresh AVAudioEngine resolves the CURRENT default input device at
        //    start. Rebuild the graph (re-applying the opt-in VPIO config).
        engine = AVAudioEngine()
        if useVoiceProcessing {
            do {
                try enableVoiceProcessing()
                applyMinimalOtherAudioDucking()
            } catch {
                log("voice-processing re-apply failed: \(error)")
            }
        }
        // Ensure the newly-selected mic is unmuted + at a usable level too.
        normalizeInputLevel(deviceID: deviceID)
        installTap()
        engine.prepare()
        do {
            try engine.start()
            log("capture resumed on \(uid)")
        } catch {
            // Leave the engine stopped; the next device-change event or
            // stall-watchdog tick retries.
            log("capture restart failed on \(uid): \(error)")
        }
    }

    /// The current default input AudioDeviceID, or `kAudioObjectUnknown` when
    /// the system has no default input device.
    private func currentDefaultInputDeviceID() -> AudioDeviceID {
        var addr = AudioObjectPropertyAddress(
            mSelector: kAudioHardwarePropertyDefaultInputDevice,
            mScope: kAudioObjectPropertyScopeGlobal,
            mElement: kAudioObjectPropertyElementMain
        )
        var deviceID = AudioDeviceID(kAudioObjectUnknown)
        var size = UInt32(MemoryLayout<AudioDeviceID>.size)
        let status = AudioObjectGetPropertyData(AudioObjectID(kAudioObjectSystemObject), &addr, 0, nil, &size, &deviceID)
        guard status == noErr else { return kAudioObjectUnknown }
        return deviceID
    }

    private func deviceUID(_ deviceID: AudioDeviceID) -> String? {
        guard deviceID != kAudioObjectUnknown else { return nil }
        var addr = AudioObjectPropertyAddress(
            mSelector: kAudioDevicePropertyDeviceUID,
            mScope: kAudioObjectPropertyScopeGlobal,
            mElement: kAudioObjectPropertyElementMain
        )
        var uid: CFString = "" as CFString
        var size = UInt32(MemoryLayout<CFString>.size)
        let status = AudioObjectGetPropertyData(deviceID, &addr, 0, nil, &size, &uid)
        guard status == noErr else { return nil }
        return uid as String
    }

    private func log(_ msg: String) {
        let ts = ISO8601DateFormatter().string(from: Date())
        FileHandle.standardError.write(Data("[\(ts)] \(msg)\n".utf8))
    }

    // MARK: - tap + resampler

    /// Accumulator for resampled mono samples; we emit 20 ms (320 sample)
    /// frames downstream.
    private var monoAccumulator: [Float] = []
    private var sampleRate: Double = 48_000

    // MARK: - input gain

    /// The built-in MacBook mic array is consistently low-gain (raw speech
    /// peaks ~0.02–0.1 = a few % of full scale). A fixed pre-gain maps it
    /// back to a healthy speech level while preserving the signal-to-noise
    /// ratio (an adaptive AGC that normalizes ambient would destroy it).
    /// A tanh soft-clip prevents harsh distortion on loud input.
    private let inputGain: Float = 6.0

    /// Raw (pre-gain) peak of the most recent frame, for diagnostics.
    private(set) var lastRawPeak: Float = 0

    // First-order high-pass (DC blocker + low-frequency hum removal). The
    // MacBook mic couples a strong ~120 Hz mains hum; real speech lives
    // 300–3000 Hz. Removing the low end lets Silero/WhisperKit see speech.
    private var hpPrevIn: Float = 0
    private var hpPrevOut: Float = 0
    /// `alpha` for a first-order high-pass: alpha = 1/(1 + 2*pi*fc/fs).
    private let hpAlpha: Float = 0.98

    private func highpass(_ samples: inout [Float]) {
        for i in samples.indices {
            let x = samples[i]
            let y = hpAlpha * (hpPrevOut + x - hpPrevIn)
            hpPrevIn = x
            hpPrevOut = y
            samples[i] = y
        }
    }

    private func applyInputGain(_ samples: inout [Float]) {
        var peak: Float = 0
        for s in samples { peak = max(peak, abs(s)) }
        lastRawPeak = peak
        for i in samples.indices {
            samples[i] = tanh(samples[i] * inputGain)
        }
    }

    private func installTap() {
        let input = engine.inputNode
        let hardwareFormat = input.outputFormat(forBus: 0)
        self.sampleRate = hardwareFormat.sampleRate
        self.monoAccumulator = []
        // Reset DSP state so the filter/gain don't carry artifacts from the
        // previously-bound device across a switch.
        self.hpPrevIn = 0
        self.hpPrevOut = 0
        self.lastRawPeak = 0
        // Refresh the stall watchdog baseline — a fresh tap may take a moment
        // to deliver its first frame.
        self.lastFrameAt = Date()

        let frameCapacity = AVAudioFrameCount(
            AudioEngine.targetSampleRate * AudioEngine.frameMillis / 1000
        )

        input.installTap(
            onBus: 0,
            bufferSize: frameCapacity,
            format: hardwareFormat
        ) { [weak self] buffer, _ in
            self?.consumeTapBuffer(buffer)
        }
    }

    /// Downmix any channel count to mono, resample to 16 kHz, accumulate,
    /// and yield 20 ms frames to the consumer.
    private func consumeTapBuffer(_ buffer: AVAudioPCMBuffer) {
        guard let chans = buffer.floatChannelData, buffer.frameLength > 0 else { return }
        let chCount = Int(buffer.format.channelCount)
        let frameLength = Int(buffer.frameLength)

        // 1. Downmix: average all input channels → mono at the hardware rate.
        var mono: [Float]
        if chCount <= 1 {
            mono = Array(UnsafeBufferPointer(start: chans[0], count: frameLength))
        } else {
            mono = [Float](repeating: 0, count: frameLength)
            for c in 0..<chCount {
                let ch = chans[c]
                for i in 0..<frameLength {
                    mono[i] += ch[i] / Float(chCount)
                }
            }
        }

        // 2. High-pass: remove the mic's strong low-frequency hum so
        //    Silero/WhisperKit see the speech band (300 Hz+).
        highpass(&mono)

        // 3. Input gain: the low-gain MacBook mic needs a fixed boost to a
        //    usable speech level (SNR-preserving; soft-clipped).
        applyInputGain(&mono)

        // 4. Resample to 16 kHz (linear interpolation).
        let ratio = Float(self.sampleRate) / Float(AudioEngine.targetSampleRate)
        if ratio <= 0 { return }
        let outCount = Int(Float(frameLength) / ratio)
        var resampled = [Float](repeating: 0, count: outCount)
        for i in 0..<outCount {
            let srcPos = Float(i) * ratio
            let i0 = Int(srcPos)
            let i1 = min(i0 + 1, frameLength - 1)
            let frac = srcPos - Float(i0)
            resampled[i] = mono[i0] * (1 - frac) + mono[i1] * frac
        }

        // 3. Accumulate and yield complete 20 ms frames.
        monoAccumulator.append(contentsOf: resampled)
        let frameSize = Int(AudioEngine.targetSampleRate * AudioEngine.frameMillis / 1000)
        while monoAccumulator.count >= frameSize {
            let frame = Array(monoAccumulator.prefix(frameSize))
            monoAccumulator.removeFirst(frameSize)
            ioLock.lock()
            let cont = continuation
            // Mark the tap as live so the capture-stall watchdog knows we're
            // still receiving frames.
            lastFrameAt = Date()
            ioLock.unlock()
            cont?.yield(frame)
        }
    }
}
