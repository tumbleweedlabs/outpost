// swift-tools-version: 5.9
import PackageDescription

// Host-side unit tests for the dependency-free transfer core
// (`swift test --package-path mobile/modules/outpost-tus/ios`).
let package = Package(
  name: "OutpostTusCore",
  platforms: [
    .iOS(.v16),
    .macOS(.v13),
  ],
  products: [
    .library(name: "OutpostTusCore", targets: ["OutpostTusCore"]),
  ],
  dependencies: [
    .package(path: "../../Packages/OutpostAuthStoreCore"),
  ],
  targets: [
    .target(
      name: "OutpostTusCore",
      dependencies: [
        .product(name: "OutpostAuthStoreCore", package: "OutpostAuthStoreCore"),
      ],
      path: "Core"
    ),
    .testTarget(
      name: "OutpostTusCoreTests",
      dependencies: [
        "OutpostTusCore",
        .product(name: "OutpostAuthStoreCore", package: "OutpostAuthStoreCore"),
      ],
      path: "Tests/OutpostTusCoreTests"
    ),
  ]
)
