// swift-tools-version: 6.2
import PackageDescription

// What a Beetle view costs on this Mac, from its source to the screen. Run with
// `swift run -c release ViewBenchmark [collection folder]`; Debug is how Story is built day to day.
// `--profile "All games"` repeats that page's first display for 10 s, for `sample` or Instruments.
let package = Package(
    name: "ViewBenchmark",
    platforms: [.macOS("27.0")],
    dependencies: [
        .package(path: "../../Packages/StoryKit"),
        .package(path: "../../Packages/OverstoryWorkspace"),
    ],
    targets: [
        .executableTarget(name: "ViewBenchmark", dependencies: [
            .product(name: "StoryKit", package: "StoryKit"),
            .product(name: "OverstoryWorkspace", package: "OverstoryWorkspace"),
        ]),
    ],
    swiftLanguageModes: [.v6]
)
