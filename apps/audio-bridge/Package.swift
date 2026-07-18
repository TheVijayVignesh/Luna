// swift-tools-version: 5.9
import PackageDescription

let package = Package(
    name: "AudioBridge",
    platforms: [
        .macOS(.v13)
    ],
    products: [
        .executable(name: "assistant-audio-bridge", targets: ["AudioBridge"]),
    ],
    dependencies: [
        // Apple-native streaming STT (Core ML on Apple Neural Engine).
        .package(url: "https://github.com/argmaxinc/WhisperKit.git", from: "0.9.0"),
        // ArgumentParser for the bridge CLI.
        .package(url: "https://github.com/apple/swift-argument-parser", from: "1.3.0"),
    ],
    targets: [
        .executableTarget(
            name: "AudioBridge",
            dependencies: [
                .product(name: "WhisperKit", package: "WhisperKit"),
                .product(name: "ArgumentParser", package: "swift-argument-parser"),
            ],
            path: "Sources/AudioBridge",
            resources: [
                // Silero VAD v6.2.1 Core ML bundle (~600 KB),
                // from aufklarer/Silero-VAD-v6.2.1-CoreML on Hugging Face.
                .copy("Resources/SileroVAD.mlmodelc"),
            ]
        ),
    ]
)
