// swift-tools-version: 6.0
import PackageDescription

let package = Package(
    name: "CloudmailMac",
    platforms: [
        .macOS(.v15)
    ],
    products: [
        .library(name: "CloudmailCore", targets: ["CloudmailCore"]),
        .executable(name: "CloudmailApp", targets: ["CloudmailApp"]),
    ],
    dependencies: [],
    targets: [
        .target(
            name: "CloudmailCore",
            dependencies: []
        ),
        .executableTarget(
            name: "CloudmailApp",
            dependencies: ["CloudmailCore"]
        ),
        .testTarget(
            name: "CloudmailMacTests",
            dependencies: ["CloudmailCore"]
        ),
    ],
    swiftLanguageModes: [.v5]
)
