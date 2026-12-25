// swift-tools-version: 6.0
import PackageDescription

let package = Package(
  name: "OutpostDriveMac",
  platforms: [
    .macOS(.v15),
  ],
  products: [
    .library(
      name: "OutpostDriveMacCore",
      targets: ["OutpostDriveMacCore"]
    ),
    .library(
      name: "OutpostDriveFileProviderAdapter",
      targets: ["OutpostDriveFileProviderAdapter"]
    ),
    .library(
      name: "OutpostDriveAppUI",
      targets: ["OutpostDriveAppUI"]
    ),
    .library(
      name: "OutpostDriveCLICore",
      targets: ["OutpostDriveCLICore"]
    ),
  ],
  dependencies: [
    .package(path: "Packages/OutpostAuthStoreCore"),
    .package(path: "Packages/OutpostTusCore"),
    .package(path: "Packages/OutpostFileProviderCore"),
  ],
  targets: [
    .target(
      name: "OutpostDriveMacCore",
      dependencies: [
        .product(name: "OutpostAuthStoreCore", package: "OutpostAuthStoreCore"),
        .product(name: "OutpostTusCore", package: "OutpostTusCore"),
        .product(name: "OutpostFileProviderCore", package: "OutpostFileProviderCore"),
      ],
      path: "Sources/OutpostDriveMacCore"
    ),
    .target(
      name: "OutpostDriveFileProviderAdapter",
      dependencies: [
        "OutpostDriveMacCore",
        .product(name: "OutpostAuthStoreCore", package: "OutpostAuthStoreCore"),
        .product(name: "OutpostTusCore", package: "OutpostTusCore"),
        .product(name: "OutpostFileProviderCore", package: "OutpostFileProviderCore"),
      ],
      path: "Sources/OutpostDriveFileProviderAdapter"
    ),
    .target(
      name: "OutpostDriveAppUI",
      dependencies: [
        "OutpostDriveMacCore",
        .product(name: "OutpostAuthStoreCore", package: "OutpostAuthStoreCore"),
        .product(name: "OutpostTusCore", package: "OutpostTusCore"),
        .product(name: "OutpostFileProviderCore", package: "OutpostFileProviderCore"),
      ],
      path: "Sources/OutpostDriveAppUI"
    ),
    .target(
      name: "OutpostDriveCLICore",
      dependencies: [
        "OutpostDriveMacCore",
        .product(name: "OutpostAuthStoreCore", package: "OutpostAuthStoreCore"),
        .product(name: "OutpostTusCore", package: "OutpostTusCore"),
        .product(name: "OutpostFileProviderCore", package: "OutpostFileProviderCore"),
      ],
      path: "Sources/OutpostDriveCLICore"
    ),
    .testTarget(
      name: "CoreTests",
      dependencies: [
        "OutpostDriveMacCore",
        .product(name: "OutpostAuthStoreCore", package: "OutpostAuthStoreCore"),
        .product(name: "OutpostTusCore", package: "OutpostTusCore"),
        .product(name: "OutpostFileProviderCore", package: "OutpostFileProviderCore"),
      ],
      path: "Tests/CoreTests"
    ),
    .testTarget(
      name: "AdapterTests",
      dependencies: [
        "OutpostDriveFileProviderAdapter",
        "OutpostDriveMacCore",
        .product(name: "OutpostAuthStoreCore", package: "OutpostAuthStoreCore"),
        .product(name: "OutpostTusCore", package: "OutpostTusCore"),
        .product(name: "OutpostFileProviderCore", package: "OutpostFileProviderCore"),
      ],
      path: "Tests/AdapterTests"
    ),
    .testTarget(
      name: "AppViewModelTests",
      dependencies: [
        "OutpostDriveAppUI",
        "OutpostDriveMacCore",
        .product(name: "OutpostAuthStoreCore", package: "OutpostAuthStoreCore"),
        .product(name: "OutpostTusCore", package: "OutpostTusCore"),
        .product(name: "OutpostFileProviderCore", package: "OutpostFileProviderCore"),
      ],
      path: "Tests/AppViewModelTests"
    ),
    .testTarget(
      name: "CLITests",
      dependencies: [
        "OutpostDriveCLICore",
        "OutpostDriveMacCore",
        .product(name: "OutpostAuthStoreCore", package: "OutpostAuthStoreCore"),
        .product(name: "OutpostTusCore", package: "OutpostTusCore"),
        .product(name: "OutpostFileProviderCore", package: "OutpostFileProviderCore"),
      ],
      path: "Tests/CLITests"
    ),
    .testTarget(
      name: "IntegrationTests",
      dependencies: [
        "OutpostDriveMacCore",
        "OutpostDriveFileProviderAdapter",
        "OutpostDriveCLICore",
        .product(name: "OutpostAuthStoreCore", package: "OutpostAuthStoreCore"),
        .product(name: "OutpostTusCore", package: "OutpostTusCore"),
        .product(name: "OutpostFileProviderCore", package: "OutpostFileProviderCore"),
      ],
      path: "Tests/IntegrationTests"
    ),
  ]
)
