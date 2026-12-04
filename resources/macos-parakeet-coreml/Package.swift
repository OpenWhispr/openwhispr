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
        .package(url: "https://github.com/FluidInference/FluidAudio.git", exact: "0.18.5", traits: []),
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
