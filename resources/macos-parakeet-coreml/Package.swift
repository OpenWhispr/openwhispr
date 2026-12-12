// swift-tools-version: 6.2
import PackageDescription

let package = Package(
    name: "ParakeetCoreMLServer",
    platforms: [
        .macOS(.v14),
    ],
    products: [
        .executable(name: "parakeet-coreml", targets: ["ParakeetCoreMLServer"]),
    ],
    dependencies: [
        .package(path: ".vendor/FluidAudio"),
    ],
    targets: [
        .executableTarget(
            name: "ParakeetCoreMLServer",
            dependencies: [
                .product(name: "FluidAudio", package: "FluidAudio"),
            ]
        ),
    ]
)
