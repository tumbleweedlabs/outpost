// swift-tools-version: 5.9
import PackageDescription

let package = Package(
  name: "OutpostBuildProvenanceCore",
  platforms: [
    .iOS(.v16),
    .macOS(.v13),
  ],
  products: [
    .library(
      name: "OutpostBuildProvenanceCore",
      targets: ["OutpostBuildProvenanceCore"]
    ),
  ],
  targets: [
    .target(
      name: "OutpostBuildProvenanceCore",
      path: "Core"
    ),
    .testTarget(
      name: "OutpostBuildProvenanceCoreTests",
      dependencies: ["OutpostBuildProvenanceCore"],
      path: "Tests/OutpostBuildProvenanceCoreTests"
    ),
  ]
)
