// swift-tools-version: 6.2
import PackageDescription

let package = Package(
    name: "NightshiftKit",
    platforms: [.macOS("26.4"), .iOS("26.4")],
    products: [
        .library(name: "NightshiftCore", targets: ["NightshiftCore"]),
        .library(name: "NightshiftGPU", targets: ["NightshiftGPU"]),
        .library(name: "NightshiftLLM", targets: ["NightshiftLLM"]),
        .library(name: "NightshiftSky", targets: ["NightshiftSky"]),
        .executable(name: "nightshift-cli", targets: ["nightshift-cli"]),
        .executable(name: "sky-preview", targets: ["sky-preview"]),
    ],
    dependencies: [
        .package(url: "https://github.com/trymirai/uzu.git", exact: "0.7.7"),
    ],
    targets: [
        .target(name: "NightshiftCore"),
        .target(name: "NightshiftGPU", dependencies: ["NightshiftCore"]),
        .target(name: "NightshiftLLM", dependencies: ["NightshiftCore", .product(name: "Uzu", package: "uzu")]),
        .target(name: "NightshiftSky"),
        .executableTarget(name: "nightshift-cli", dependencies: ["NightshiftCore", "NightshiftGPU", "NightshiftLLM"]),
        .executableTarget(name: "sky-preview", dependencies: ["NightshiftSky"]),
    ],
    swiftLanguageModes: [.v5]
)
