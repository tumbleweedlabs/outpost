// swift-tools-version: 6.0
import PackageDescription

let package = Package(
    name: "OutpostDriveMacSpike",
    platforms: [
        .macOS(.v15),
    ],
    products: [
        .library(
            name: "SpikeCore",
            targets: ["SpikeCore"]
        ),
    ],
    targets: [
        .target(
            name: "SpikeCore",
            path: "Sources/SpikeCore"
        ),
        .testTarget(
            name: "SpikeCoreTests",
            dependencies: ["SpikeCore"],
            path: "Tests/SpikeCoreTests"
        ),
    ]
)
