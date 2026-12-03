import AppKit
import Foundation
import ImageIO
import NightshiftSky
import SwiftUI
import UniformTypeIdentifiers

enum Scenario: String, CaseIterable {
    case empty, idle, busy, phone
}

struct PreviewRandom {
    static func value(_ a: Int, _ b: Int) -> Double {
        var z = UInt64(bitPattern: Int64(a &* 73_856_093 ^ b &* 19_349_663)) &+ 0x9E37_79B9_7F4A_7C15
        z = (z ^ (z >> 30)) &* 0xBF58_476D_1CE4_E5B9
        z = (z ^ (z >> 27)) &* 0x94D0_49BB_1331_11EB
        z ^= z >> 31
        return Double(z % 1_000_000) / 1_000_000
    }
}

enum ScenarioBuilder {
    static let names = [
        "mbp-ilona", "studio-north", "air-kaamos", "iphone-sami", "ipad-reindeer", "web-rovaniemi",
        "mini-ivalo", "iphone-aino", "mbp-lapland", "web-tromso", "iphone-kiruna", "ipad-inari",
        "air-saariselka", "web-abisko", "mbp-utsjoki", "iphone-levi",
    ]

    static func kind(for name: String) -> SkyNodeKind {
        if name.hasPrefix("iphone") { return .iphone }
        if name.hasPrefix("ipad") { return .ipad }
        if name.hasPrefix("web") { return .web }
        return .mac
    }

    static func nodes(for scenario: Scenario, time: Double) -> [SkyNode] {
        switch scenario {
        case .empty:
            return []
        case .phone:
            return [SkyNode(id: "iphone-self", kind: .iphone, online: true, activity: Float(0.55 + 0.3 * sin(time * 0.4)), isSelf: true)]
        case .idle:
            return names.prefix(8).enumerated().map { index, name in
                SkyNode(id: name, kind: kind(for: name), online: index != 5, activity: Float(0.08 + 0.22 * PreviewRandom.value(index, 3)), isSelf: index == 2)
            } + [SkyNode(id: "verda", kind: .cloud, online: true, activity: 0.1, isSelf: false)]
        case .busy:
            return names.prefix(14).enumerated().map { index, name in
                SkyNode(id: name, kind: kind(for: name), online: index != 9, activity: Float(0.5 + 0.5 * PreviewRandom.value(index, 7)), isSelf: index == 2)
            } + [SkyNode(id: "verda", kind: .cloud, online: true, activity: 0.6, isSelf: false)]
        }
    }

    static func pulses(for scenario: Scenario, nodes: [SkyNode], time: Double, now: Date) -> [SkyPulse] {
        let online = nodes.filter(\.online)
        guard !online.isEmpty else { return [] }
        let rate: Double
        switch scenario {
        case .empty: return []
        case .idle: rate = 0.5
        case .busy: rate = 22
        case .phone: rate = 0.45
        }
        var result: [SkyPulse] = []
        let first = Int(((time - 6) * rate).rounded(.down))
        let last = Int((time * rate).rounded(.up))
        func add(_ kind: SkyPulseKind, _ slot: Int, _ node: SkyNode, _ at: Double) {
            guard at <= time, at >= time - 3 else { return }
            result.append(SkyPulse(id: "\(scenario.rawValue)-\(slot)-\(kind.rawValue)", nodeId: node.id, kind: kind, at: now.addingTimeInterval(at - time)))
        }
        for slot in max(first, 0)...max(last, 0) {
            let start = Double(slot) / rate
            let node = online[Int(PreviewRandom.value(slot, 1) * Double(online.count)) % online.count]
            let roll = PreviewRandom.value(slot, 2)
            if scenario == .idle && roll < 0.12 {
                add(.joined, slot, node, start)
                continue
            }
            add(.assigned, slot, node, start)
            let duration = 0.7 + 1.8 * PreviewRandom.value(slot, 3)
            if roll < 0.08 {
                add(.rejected, slot, node, start + duration)
            } else {
                add(.accepted, slot, node, start + duration)
                add(.paid, slot, node, start + duration + 0.35)
            }
        }
        return result
    }

    static func scene(for scenario: Scenario, time: Double, now: Date) -> SkyScene {
        let nodes = nodes(for: scenario, time: time)
        let pulses = pulses(for: scenario, nodes: nodes, time: time, now: now)
        switch scenario {
        case .empty: return SkyScene(nodes: nodes, pulses: pulses, energy: 0, thinking: false)
        case .idle: return SkyScene(nodes: nodes, pulses: pulses, energy: 0.18, thinking: false)
        case .busy: return SkyScene(nodes: nodes, pulses: pulses, energy: 0.92, thinking: true)
        case .phone: return SkyScene(nodes: nodes, pulses: pulses, energy: 0.45, thinking: false)
        }
    }
}

struct Options {
    var snapshot: String?
    var bench: Int?
    var size: (Int, Int)?
    var scale: Float?
    var time = 12.5
    var scenario = Scenario.busy
    var energy: Float?
    var auroraFraction: Float?
    var auroraSteps: Int?
    var adaptive = false
    var style = SkyStyle.standard
    var overlay = false
    var pulses: [(SkyPulseKind, Double)] = []
    var only = false
    var linear = false
    var sequence: Int?
    var fps = 30.0
    var calm: [CGRect] = []

    init(arguments: [String]) {
        var index = 1
        func next() -> String? {
            index += 1
            return index < arguments.count ? arguments[index] : nil
        }
        while index < arguments.count {
            switch arguments[index] {
            case "--snapshot": snapshot = next()
            case "--bench": bench = next().flatMap { Int($0) }
            case "--size":
                if let text = next() {
                    let parts = text.lowercased().split(separator: "x").compactMap { Int($0) }
                    if parts.count == 2 { size = (parts[0], parts[1]) }
                }
            case "--scale": scale = next().flatMap { Float($0) }
            case "--time": time = next().flatMap { Double($0) } ?? time
            case "--scenario": scenario = next().flatMap { Scenario(rawValue: $0) } ?? scenario
            case "--energy": energy = next().flatMap { Float($0) }
            case "--aurora-fraction": auroraFraction = next().flatMap { Float($0) }
            case "--aurora-steps": auroraSteps = next().flatMap { Int($0) }
            case "--adaptive": adaptive = true
            case "--style": style = next().flatMap { SkyStyle(rawValue: $0) } ?? style
            case "--overlay": overlay = true
            case "--only": only = true
            case "--linear": linear = true
            case "--sequence": sequence = next().flatMap { Int($0) }
            case "--fps": fps = next().flatMap { Double($0) } ?? fps
            case "--calm":
                if let text = next() {
                    let parts = text.split(separator: ",").compactMap { Double($0) }
                    if parts.count == 4 { calm.append(CGRect(x: parts[0], y: parts[1], width: parts[2], height: parts[3])) }
                }
            case "--pulse":
                if let text = next() {
                    let parts = text.split(separator: ":")
                    if parts.count == 2, let kind = SkyPulseKind(rawValue: String(parts[0])), let age = Double(parts[1]) {
                        pulses.append((kind, age))
                    }
                }
            default: break
            }
            index += 1
        }
    }
}

func writePNG(_ image: CGImage, to path: String) throws {
    let url = URL(fileURLWithPath: path)
    guard let destination = CGImageDestinationCreateWithURL(url as CFURL, UTType.png.identifier as CFString, 1, nil) else {
        throw NSError(domain: "sky-preview", code: 1, userInfo: [NSLocalizedDescriptionKey: "cannot create \(path)"])
    }
    CGImageDestinationAddImage(destination, image, nil)
    guard CGImageDestinationFinalize(destination) else {
        throw NSError(domain: "sky-preview", code: 2, userInfo: [NSLocalizedDescriptionKey: "cannot write \(path)"])
    }
}

func mockOverlay(_ image: CGImage, scene: SkyScene, scale: Float) -> CGImage {
    let width = image.width
    let height = image.height
    guard let space = CGColorSpace(name: CGColorSpace.sRGB),
          let context = CGContext(data: nil, width: width, height: height, bitsPerComponent: 8, bytesPerRow: width * 4, space: space, bitmapInfo: CGImageAlphaInfo.noneSkipFirst.rawValue | CGBitmapInfo.byteOrder32Little.rawValue) else { return image }
    context.draw(image, in: CGRect(x: 0, y: 0, width: width, height: height))
    let s = CGFloat(scale)
    let graphics = NSGraphicsContext(cgContext: context, flipped: false)
    NSGraphicsContext.saveGraphicsState()
    NSGraphicsContext.current = graphics
    func draw(_ text: String, x: CGFloat, top: CGFloat, size: CGFloat, mono: Bool = false, weight: NSFont.Weight = .regular) {
        let font = mono ? NSFont.monospacedDigitSystemFont(ofSize: size * s, weight: weight) : NSFont.systemFont(ofSize: size * s, weight: weight)
        let string = NSAttributedString(string: text, attributes: [.font: font, .foregroundColor: NSColor.white])
        string.draw(at: CGPoint(x: x * s, y: CGFloat(height) - top * s - font.ascender + font.descender))
    }
    let pointSize = CGSize(width: CGFloat(width) / s, height: CGFloat(height) / s)
    let tall = pointSize.height > pointSize.width
    let left: CGFloat = tall ? 24 : pointSize.width * 0.033
    let block: CGFloat = pointSize.height * (tall ? 0.2 : 0.3)
    draw("Nocturne", x: left, top: pointSize.height * 0.055, size: 15, weight: .heavy)
    draw(tall ? "H100s under $2.50" : "H100s in Europe under $2.50 an hour", x: left, top: block, size: tall ? 24 : 30, weight: .bold)
    draw("Which GPU clouds in Europe rent an H100 for under $2.50 an hour?", x: left, top: block + 46, size: tall ? 10 : 13)
    draw("5,760 credits   $0.0058   25 s", x: left, top: block + 84, size: 20, mono: true)
    let positions = SkyLayout.positions(for: scene.nodes, in: pointSize)
    for node in scene.nodes {
        guard let point = positions[node.id] else { continue }
        draw(node.id, x: point.x + 14, top: point.y - 6, size: 10, weight: .medium)
    }
    draw("Ask the pool", x: pointSize.width * (tall ? 0.08 : 0.26), top: pointSize.height * 0.905, size: 17)
    draw("details D    new question esc", x: pointSize.width * (tall ? 0.5 : 0.82), top: pointSize.height * 0.93, size: 10)
    NSGraphicsContext.restoreGraphicsState()
    return context.makeImage() ?? image
}

let options = Options(arguments: CommandLine.arguments)

if options.snapshot != nil || options.bench != nil {
    let defaultSize = options.scenario == .phone ? (1179, 2556) : (1920, 1080)
    let size = options.size ?? defaultSize
    let scale = options.scale ?? (options.scenario == .phone && options.size == nil ? 3 : 1)
    let now = Date(timeIntervalSince1970: 1_800_000_000)
    var scene = ScenarioBuilder.scene(for: options.scenario, time: options.time, now: now)
    if let energy = options.energy { scene.energy = energy }
    if options.only { scene.pulses = [] }
    for (index, entry) in options.pulses.enumerated() where !scene.nodes.isEmpty {
        let node = scene.nodes[index % scene.nodes.count]
        scene.pulses.append(SkyPulse(id: "manual-\(index)", nodeId: node.id, kind: entry.0, at: now.addingTimeInterval(-entry.1)))
    }
    scene.calmZones = options.calm
    do {
        if let count = options.sequence, let prefix = options.snapshot {
            for frame in 0..<count {
                let time = options.time + Double(frame) / options.fps
                let frameNow = now.addingTimeInterval(Double(frame) / options.fps)
                var frameScene = ScenarioBuilder.scene(for: options.scenario, time: time, now: frameNow)
                if let energy = options.energy { frameScene.energy = energy }
                if options.only { frameScene.pulses = [] }
                frameScene.calmZones = options.calm
                let image = try SkyOffscreen.renderImage(scene: frameScene, width: size.0, height: size.1, scale: scale, time: time, now: frameNow, style: options.style)
                try writePNG(image, to: String(format: "%@-%04d.png", prefix, frame))
            }
            print("wrote \(count) frames")
            exit(0)
        }
        if let path = options.snapshot {
            let image = try SkyOffscreen.renderImage(scene: scene, width: size.0, height: size.1, scale: scale, time: options.time, now: now, auroraFraction: options.auroraFraction, auroraSteps: options.auroraSteps, style: options.style, extendedRange: options.linear)
            try writePNG(options.overlay ? mockOverlay(image, scene: scene, scale: scale) : image, to: path)
            print("wrote \(path) \(size.0)x\(size.1) scale \(scale) scenario \(options.scenario.rawValue) time \(options.time)")
        }
        if let frames = options.bench {
            let result = try SkyOffscreen.benchmark(scene: scene, width: size.0, height: size.1, scale: scale, frames: frames, time: options.time, now: now, auroraFraction: options.auroraFraction, auroraSteps: options.auroraSteps, adaptive: options.adaptive, style: options.style)
            print(String(format: "bench %dx%d scale %.0f: min %.2f ms, median %.2f ms, p90 %.2f ms, aurora fraction %.2f, steps %d", size.0, size.1, scale, result.minimumMilliseconds, result.medianMilliseconds, result.p90Milliseconds, result.auroraFraction, result.auroraSteps))
        }
        exit(0)
    } catch {
        print("sky-preview: \(error)")
        exit(1)
    }
}

final class PreviewClock: ObservableObject {
    @Published var scene = SkyScene()
    @Published var label = ""
    private var timer: Timer?
    private let start = Date()
    private let cycle: [Scenario] = [.idle, .busy, .empty, .busy, .phone]

    init() {
        timer = Timer.scheduledTimer(withTimeInterval: 0.1, repeats: true) { [weak self] _ in
            self?.tick()
        }
        tick()
    }

    private func tick() {
        let now = Date()
        let time = now.timeIntervalSince(start)
        let scenario = cycle[Int(time / 16) % cycle.count]
        scene = ScenarioBuilder.scene(for: scenario, time: time, now: now)
        label = scenario.rawValue
    }
}

struct PreviewRoot: View {
    @StateObject private var clock = PreviewClock()

    var body: some View {
        ZStack(alignment: .bottomLeading) {
            SkyView(scene: clock.scene)
            Text(clock.label)
                .font(.system(size: 11, design: .monospaced))
                .foregroundStyle(Color(white: 0.45))
                .padding(12)
        }
        .background(Color.black)
    }
}

let app = NSApplication.shared
app.setActivationPolicy(.regular)
let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 1440, height: 810), styleMask: [.titled, .closable, .resizable, .miniaturizable], backing: .buffered, defer: false)
window.title = "sky-preview"
window.backgroundColor = .black
window.contentView = NSHostingView(rootView: PreviewRoot())
window.center()
window.makeKeyAndOrderFront(nil)
app.activate(ignoringOtherApps: true)
app.run()
