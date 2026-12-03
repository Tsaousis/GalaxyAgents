import SwiftUI
import NightshiftCore
import NightshiftSky

struct SkyLayer: View {
    let model: AppModel
    var calm: [CGRect] = []

    var body: some View {
        SkyView(scene: model.skyScene(calm: calm))
            .background(Ink.navy)
            .ignoresSafeArea()
            .accessibilityHidden(true)
    }
}

struct PlacedLabel: Identifiable {
    var id: String
    var name: String
    var detail: String?
    var paid: Bool
    var busy: Bool
    var star: CGPoint
    var flip: Bool
    var gap: CGFloat
}

struct StarLabels: View {
    let model: AppModel
    var exclusions: [CGRect] = []
    var hideSelf = false
    @Environment(\.typeScale) private var scale

    var body: some View {
        GeometryReader { geo in
            let placed = placements(in: geo.size)
            ForEach(placed) { label in
                StarLabel(name: label.name, detail: label.detail, paid: label.paid, busy: label.busy, alignment: label.flip ? .trailing : .leading)
                    .frame(width: labelWidth, alignment: label.flip ? .trailing : .leading)
                    .position(
                        x: label.flip ? label.star.x - label.gap - labelWidth / 2 : label.star.x + label.gap + labelWidth / 2,
                        y: label.star.y
                    )
                    .transition(.opacity)
            }
            .animation(Motion.drift, value: placed.map(\.id))
        }
        .allowsHitTesting(false)
    }

    private var labelWidth: CGFloat { 230 * scale.unit }
    private var gap: CGFloat { scale.pt(24) }

    private func estimatedWidth(_ name: String, _ detail: String?) -> CGFloat {
        let nameWidth = CGFloat(name.count) * 7.4 * scale.unit
        let detailWidth = CGFloat(detail?.count ?? 0) * 7.3 * scale.unit
        return min(labelWidth, max(nameWidth, detailWidth))
    }

    private func placements(in size: CGSize) -> [PlacedLabel] {
        let positions = SkyLayout.positions(for: model.skyNodes, in: size)
        guard !positions.isEmpty else { return [] }
        let me = model.selfId
        let devices = (model.snapshot?.devices ?? [])
            .filter { $0.online && positions[$0.id] != nil && model.spotlights[$0.id] != nil && !(hideSelf && $0.id == me) }
            .sorted { a, b in
                let ra = (a.id == me ? 0 : a.currentJobId != nil ? 1 : 2)
                let rb = (b.id == me ? 0 : b.currentJobId != nil ? 1 : 2)
                if ra != rb { return ra < rb }
                return a.earnedMicros > b.earnedMicros
            }
        var taken = exclusions
        var result: [PlacedLabel] = []
        let starRects = positions.values.map { CGRect(x: $0.x - 12, y: $0.y - 12, width: 24, height: 24) }
        for device in devices {
            guard let star = positions[device.id] else { continue }
            let name = device.id == me ? "\(device.caps.name) · this \(DeviceWords.selfNoun)" : device.caps.name
            let gain = model.gains[device.id]
            let detail = gain.map { Credits.gain($0.micros) } ?? model.doingLine(for: device).map { Words.plain($0) }
            let width = estimatedWidth(name, detail)
            let height = (detail == nil ? 20 : 38) * scale.unit
            let gap = device.caps.kind == .cloud ? self.gap + scale.pt(10) : self.gap
            let right = CGRect(x: star.x + gap, y: star.y - height / 2, width: width, height: height)
            let left = CGRect(x: star.x - gap - width, y: star.y - height / 2, width: width, height: height)
            let preferLeft = star.x + gap + width > size.width - 24
            let candidates = preferLeft ? [(left, true), (right, false)] : [(right, false), (left, true)]
            for (rect, flip) in candidates {
                guard rect.minX > 16, rect.maxX < size.width - 16 else { continue }
                let blocked = taken.contains { $0.intersects(rect) } || starRects.contains { $0.intersects(rect) }
                if blocked { continue }
                taken.append(rect.insetBy(dx: -10, dy: -6))
                result.append(PlacedLabel(id: device.id, name: name, detail: detail, paid: gain != nil, busy: device.currentJobId != nil, star: star, flip: flip, gap: gap))
                break
            }
        }
        return result
    }
}

struct StarLabel: View {
    let name: String
    let detail: String?
    let paid: Bool
    let busy: Bool
    let alignment: HorizontalAlignment
    @Environment(\.typeScale) private var scale

    var body: some View {
        VStack(alignment: alignment, spacing: scale.pt(2)) {
            Text(name)
                .font(scale.sans(13, .semibold))
                .foregroundStyle(Ink.primary.opacity(busy || paid ? 1 : 0.8))
            if let detail {
                Text(detail)
                    .font(scale.mono(12, paid ? .semibold : .regular))
                    .foregroundStyle(paid ? Ink.warm : Ink.primary.opacity(0.78))
                    .contentTransition(.opacity)
                    .transition(.opacity)
            }
        }
        .lineLimit(1)
        .fixedSize()
        .inked()
        .animation(Motion.quick, value: detail)
    }
}
