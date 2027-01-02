// swift-tools-version: 6.2
import PackageDescription

// What keeping one edit costs: from the editor handing over a page's new source to the edit being
// on disk and readable. Run with `swift run -c release SaveBenchmark`; Debug is how Story is built
// day to day.
let package = Package(
    name: "SaveBenchmark",
    platforms: [.macOS("27.0")],
    dependencies: [
        .package(path: "../../Packages/Overstory"),
        .package(path: "../../Packages/OverstoryWorkspace"),
        .package(path: "../../Packages/OverstoryWorkingTree"),
    ],
    targets: [
        .executableTarget(name: "SaveBenchmark", dependencies: [
            .product(name: "Overstory", package: "Overstory"),
            .product(name: "OverstoryWorkspace", package: "OverstoryWorkspace"),
            .product(name: "OverstoryWorkingTree", package: "OverstoryWorkingTree"),
        ]),
    ],
    swiftLanguageModes: [.v6]
)
