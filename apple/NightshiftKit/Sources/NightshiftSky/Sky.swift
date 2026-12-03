import SwiftUI

public enum SkyStyle: String, Sendable, CaseIterable {
    case print, photographic

    public static let standard = SkyStyle.print
}

public enum SkyNodeKind: String, Sendable {
    case mac, iphone, ipad, web, cloud
}

public struct SkyNode: Identifiable, Equatable, Sendable {
    public var id: String
    public var kind: SkyNodeKind
    public var online: Bool
    public var activity: Float
    public var isSelf: Bool

    public init(id: String, kind: SkyNodeKind, online: Bool, activity: Float, isSelf: Bool) {
        self.id = id
        self.kind = kind
        self.online = online
        self.activity = activity
        self.isSelf = isSelf
    }
}

public enum SkyPulseKind: String, Sendable {
    case assigned, accepted, rejected, paid, joined, left
}

public struct SkyPulse: Identifiable, Equatable, Sendable {
    public var id: String
    public var nodeId: String
    public var kind: SkyPulseKind
    public var at: Date

    public init(id: String, nodeId: String, kind: SkyPulseKind, at: Date) {
        self.id = id
        self.nodeId = nodeId
        self.kind = kind
        self.at = at
    }
}

public struct SkyScene: Equatable, Sendable {
    public var nodes: [SkyNode]
    public var pulses: [SkyPulse]
    public var energy: Float
    public var thinking: Bool
    public var calmZones: [CGRect]

    public init(nodes: [SkyNode] = [], pulses: [SkyPulse] = [], energy: Float = 0, thinking: Bool = false, calmZones: [CGRect] = []) {
        self.nodes = nodes
        self.pulses = pulses
        self.energy = energy
        self.thinking = thinking
        self.calmZones = calmZones
    }
}

public enum SkyLayout {
    public static let slotCount = 64

    public static func positions(for nodes: [SkyNode], in size: CGSize) -> [String: CGPoint] {
        guard size.width > 1, size.height > 1, !nodes.isEmpty else { return [:] }
        let slots = slotPoints(in: size)
        let region = skyRegion(in: size)
        var taken = Set<Int>()
        var result: [String: CGPoint] = [:]
        let portrait = size.height > size.width
        let hero = selfPoint(in: size)
        let heroId = portrait ? nodes.first(where: \.isSelf)?.id : nil
        if heroId != nil {
            for (index, slot) in slots.enumerated() where abs(slot.x - hero.x) < size.width * 0.3 && abs(slot.y - hero.y) < size.height * 0.07 {
                taken.insert(index)
            }
        }
        for id in Set(nodes.map(\.id)).sorted() {
            if id == heroId {
                result[id] = hero
                continue
            }
            var state = stableHash(id)
            var chosen: Int?
            for _ in 0..<(slots.count * 6) {
                let slot = Int(splitMix(&state) % UInt64(slots.count))
                if !taken.contains(slot) {
                    chosen = slot
                    break
                }
            }
            if let chosen {
                taken.insert(chosen)
                result[id] = slots[chosen]
            } else {
                let a = Double(splitMix(&state) % 10_000) / 10_000
                let b = Double(splitMix(&state) % 10_000) / 10_000
                result[id] = CGPoint(x: region.minX + region.width * a, y: region.minY + region.height * b)
            }
        }
        return result
    }

    public static func origin(in size: CGSize) -> CGPoint {
        let portrait = size.height > size.width
        return CGPoint(x: size.width * 0.5, y: size.height * (portrait ? 0.15 : 0.14))
    }

    public static func selfPoint(in size: CGSize) -> CGPoint {
        CGPoint(x: size.width * 0.5, y: size.height * 0.335)
    }

    public static func horizon(in size: CGSize) -> CGFloat {
        horizon(in: size, style: .standard)
    }

    public static func horizon(in size: CGSize, style: SkyStyle) -> CGFloat {
        let portrait = size.height > size.width
        switch style {
        case .print: return size.height * SkyPrintRenderer.horizonFraction(portrait: portrait)
        case .photographic: return size.height * (portrait ? 0.88 : 0.885)
        }
    }

    static func skyRegion(in size: CGSize) -> CGRect {
        let portrait = size.height > size.width
        if portrait {
            return CGRect(x: size.width * 0.1, y: size.height * 0.07, width: size.width * 0.66, height: size.height * 0.64)
        }
        return CGRect(x: size.width * 0.07, y: size.height * 0.07, width: size.width * 0.79, height: size.height * 0.66)
    }

    static func slotPoints(in size: CGSize) -> [CGPoint] {
        let region = skyRegion(in: size)
        let pole = origin(in: size)
        let portrait = size.height > size.width
        let exclusionX = size.width * (portrait ? 0.24 : 0.15)
        let exclusionY = size.height * (portrait ? 0.075 : 0.17)
        let plastic = 1.324717957244746
        let stepX = 1 / plastic
        let stepY = 1 / (plastic * plastic)
        let spacing = sqrt(Double(region.width * region.height) / Double(slotCount)) * 0.18
        var points: [CGPoint] = []
        var index = 0
        while points.count < slotCount && index < 4096 {
            index += 1
            let u = (0.5 + stepX * Double(index)).truncatingRemainder(dividingBy: 1)
            let v = (0.5 + stepY * Double(index)).truncatingRemainder(dividingBy: 1)
            var jitterState = UInt64(index) &* 0x9E37_79B9_7F4A_7C15
            let jx = (Double(splitMix(&jitterState) % 1000) / 1000 - 0.5) * spacing
            let jy = (Double(splitMix(&jitterState) % 1000) / 1000 - 0.5) * spacing
            let x = region.minX + region.width * u + jx
            let y = region.minY + region.height * v + jy
            let dx = (x - pole.x) / exclusionX
            let dy = (y - pole.y) / exclusionY
            if dx * dx + dy * dy < 1 { continue }
            points.append(CGPoint(x: x, y: y))
        }
        return points
    }

    static func stableHash(_ text: String) -> UInt64 {
        var hash: UInt64 = 0xCBF2_9CE4_8422_2325
        for byte in text.utf8 {
            hash ^= UInt64(byte)
            hash = hash &* 0x0000_0100_0000_01B3
        }
        return hash
    }

    static func splitMix(_ state: inout UInt64) -> UInt64 {
        state = state &+ 0x9E37_79B9_7F4A_7C15
        var z = state
        z = (z ^ (z >> 30)) &* 0xBF58_476D_1CE4_E5B9
        z = (z ^ (z >> 27)) &* 0x94D0_49BB_1331_11EB
        return z ^ (z >> 31)
    }
}

public struct SkyView: View {
    private let scene: SkyScene
    private let style: SkyStyle

    public init(scene: SkyScene) {
        self.scene = scene
        self.style = .standard
    }

    public init(scene: SkyScene, style: SkyStyle) {
        self.scene = scene
        self.style = style
    }

    public var body: some View {
        SkyMetalView(scene: scene, style: style)
            .id(style)
            .background(style == .print ? Color(red: 0.0196, green: 0.0392, blue: 0.1412) : Color.black)
    }
}
